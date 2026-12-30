// SPDX-License-Identifier: GPL-2.0-only
/*
 * For tests in QEMU only, never for a phone: what the drivers of the A13's
 * CSOT panel (Novatek NT36672C) talk to.
 *
 * "test,fake-nt36672c-spi": an SPI controller with the chip's touch part on
 * it. It keeps to what Samsung's driver tells of the chip: pages and
 * offsets, a dummy byte in reads, a boot loader that checks code and data
 * against the CRCs given to it, a firmware that answers from its event
 * buffer once started. It counts what a careful chip would not forgive
 * (a write to the SRAM while the firmware runs, a transfer of no meaning).
 *
 * "test,fake-dsi": a DSI host that writes down every command the panel
 * driver sends and, as the real chip, loses the touch firmware when the
 * panel is reset (its reset GPIO is a fake one here too).
 *
 * All of it is driven from /sys/kernel/debug/fake-a13/ by nt36672c-test.c.
 */

#include <linux/crc32.h>
#include <linux/debugfs.h>
#include <linux/gpio/driver.h>
#include <linux/hex.h>
#include <linux/interrupt.h>
#include <linux/irq_sim.h>
#include <linux/irqdomain.h>
#include <linux/ktime.h>
#include <linux/module.h>
#include <linux/of.h>
#include <linux/platform_device.h>
#include <linux/random.h>
#include <linux/seq_file.h>
#include <linux/spi/spi.h>
#include <linux/uaccess.h>
#include <linux/unaligned.h>
#include <linux/vmalloc.h>

#include <drm/drm_mipi_dsi.h>
#include <drm/drm_panel.h>

#define SRAM	0x40000
#define EVENTS	0x22d00
#define LOG	SZ_64K

static struct chip {
	struct mutex lock;
	u8 *mem;		/* SRAM and registers: 0 to SRAM */
	u32 page;
	bool running;
	bool wdt;		/* reset by its watchdog: 0xfd to every read */
	unsigned int polls;	/* of the state, since the start */
	/* counts and faults */
	unsigned int starts, bad_crc, bad_use, reads, fail_starts, spi_errors;
	u8 id0;
	struct irq_domain *domain;
} chip;

static struct {
	struct mipi_dsi_host host;
	struct mipi_dsi_device *dev;
	struct drm_panel *panel;
	char *log;
	size_t len;
	ktime_t last;
	int fail_after;		/* commands until one fails; -1: none does */
	bool in_reset;
} dsi;

static struct dentry *dir;

static u32 le(u32 at, int n)
{
	u32 v = 0;

	while (n--)
		v = v << 8 | chip.mem[at + n];
	return v;
}

/* the chip lost its power or was reset: nothing in the SRAM survives */
static void chip_reset(void)
{
	mutex_lock(&chip.lock);
	get_random_bytes(chip.mem, SRAM);
	memset(chip.mem + 0x3f000, 0, 0x1000);
	memset(chip.mem + EVENTS, 0, 0x100);
	chip.running = false;
	chip.wdt = false;
	chip.page = 0x1234 << 7;
	mutex_unlock(&chip.lock);
}

static void chip_boot(void)
{
	u32 code = le(0x3f128, 3), code_len = (le(0x3f118, 3) & 0x1ffff) + 1;
	u32 data = le(0x3f12c, 3), data_len = (le(0x3f130, 3) & 0x1ffff) + 1;
	static const u8 info[] = { 0x04, 0xfb, 18, 32, 1080 >> 8, 1080 & 0xff,
				   2408 >> 8, 2408 & 0xff };

	if (!(chip.mem[0x3f30e] & BIT(7)) || code + code_len > 0x3f000 ||
	    data + data_len > 0x3f000 ||
	    crc32_be(~0, chip.mem + code, code_len) != le(0x3f100, 4) ||
	    crc32_be(~0, chip.mem + data, data_len) != le(0x3f104, 4)) {
		chip.bad_crc++;
		return;
	}
	if (chip.fail_starts) {
		chip.fail_starts--;
		return;
	}
	/* the host's command must be there and the old state cleared */
	if (chip.mem[EVENTS + 0x50] != 0xae || chip.mem[EVENTS + 0x60])
		chip.bad_use++;
	chip.running = true;
	chip.polls = 0;
	chip.starts++;
	memcpy(chip.mem + EVENTS + 0x78, info, sizeof(info));
	memset(chip.mem + EVENTS, 0xff, 108);
}

static void chip_write(const u8 *d, size_t len)
{
	u32 at = chip.page | (d[0] & 0x7f);

	d++;
	len--;
	if (d[-1] == 0xff && len == 2) {
		chip.page = (d[0] << 8 | d[1]) << 7;
		return;
	}
	if (at == 0x7fff80)	/* the engineering reset */
		return;
	if (at + len > SRAM) {
		chip.bad_use++;
		return;
	}
	if (at == 0x3f0fe) {
		if (len == 1 && d[0] == 0x69) {
			chip.running = false;
			chip.wdt = false;
		} else
			chip.bad_use++;
		return;
	}
	if (chip.wdt)		/* only the boot loader's command helps */
		chip.bad_use++;
	if (chip.running && (at < EVENTS || at >= EVENTS + 0x100) && at < 0x3f000)
		chip.bad_use++;
	memcpy(chip.mem + at, d, len);
	if (at == 0x3f10d && d[0] == 1)
		chip_boot();
}

static void chip_read(u8 offset, u8 *d, size_t len)
{
	u32 at = chip.page | offset;
	const u8 id[] = { chip.id0, 0x5a, 0xa5, 0x72, 0x66, 0x03 };

	chip.reads++;
	if (chip.wdt) {
		memset(d, 0xfd, len);
		return;
	}
	if (at + len > SRAM) {
		chip.bad_use++;
		memset(d, 0, len);
		return;
	}
	if (at == EVENTS + 0x60 && chip.running) {
		chip.polls++;
		/* initialised after 3 looks, its baseline taken after 8 */
		chip.mem[at] = chip.polls < 3 ? 0 : chip.polls < 8 ? 0xa0 : 0xa3;
	}
	memcpy(d, chip.mem + at, len);
	/* the ID shows only in the boot loader */
	if (at == 0x1f64e && !chip.running)
		memcpy(d, id, min(len, sizeof(id)));
}

static int fake_transfer(struct spi_controller *ctlr, struct spi_message *msg)
{
	struct spi_transfer *t;
	const u8 *tx = NULL;
	size_t txlen = 0;
	int ret = 0;

	mutex_lock(&chip.lock);
	if (chip.spi_errors) {
		chip.spi_errors--;
		ret = -EIO;
	}
	msg->actual_length = 0;
	list_for_each_entry(t, &msg->transfers, transfer_list) {
		if (ret)
			break;
		if (msg->spi->mode & SPI_MODE_X_MASK)
			chip.bad_use++;	/* mode 0 only */
		if (t->tx_buf && !t->rx_buf && !txlen) {
			tx = t->tx_buf;
			txlen = t->len;
			if (tx[0] & 0x80)
				chip_write(tx, txlen);
			else if (txlen != 2 || list_is_last(&t->transfer_list, &msg->transfers))
				chip.bad_use++;	/* a read: offset, dummy, data */
		} else if (t->rx_buf && !t->tx_buf && txlen == 2 && !(tx[0] & 0x80)) {
			chip_read(tx[0], t->rx_buf, t->len);
		} else {
			chip.bad_use++;
		}
		msg->actual_length += t->len;
	}
	mutex_unlock(&chip.lock);
	msg->status = ret;
	spi_finalize_current_message(ctlr);

	return 0;
}

/* --- the panel's side ----------------------------------------------------- */

__printf(1, 2) static void dsi_log(const char *fmt, ...)
{
	va_list args;

	va_start(args, fmt);
	dsi.len += vscnprintf(dsi.log + dsi.len, LOG - dsi.len, fmt, args);
	va_end(args);
}

/* how long since the line before, in whole ms */
static void dsi_log_time(void)
{
	ktime_t now = ktime_get();

	dsi_log("%lld ", ktime_ms_delta(now, dsi.last));
	dsi.last = now;
}

static ssize_t fake_dsi_transfer(struct mipi_dsi_host *host,
				 const struct mipi_dsi_msg *msg)
{
	const u8 *d = msg->tx_buf;
	size_t i;

	if (!dsi.fail_after)
		return -ETIMEDOUT;
	if (dsi.fail_after > 0)
		dsi.fail_after--;
	dsi_log_time();
	dsi_log("dcs");
	for (i = 0; i < msg->tx_len; i++)
		dsi_log(" %02x", d[i]);
	dsi_log(dsi.in_reset ? " IN-RESET\n" : "\n");

	return msg->tx_len;
}

static int fake_dsi_attach(struct mipi_dsi_host *host, struct mipi_dsi_device *dev)
{
	dsi.dev = dev;
	return 0;
}

static int fake_dsi_detach(struct mipi_dsi_host *host, struct mipi_dsi_device *dev)
{
	dsi.dev = NULL;
	return 0;
}

static const struct mipi_dsi_host_ops fake_dsi_ops = {
	.attach = fake_dsi_attach,
	.detach = fake_dsi_detach,
	.transfer = fake_dsi_transfer,
};

/* line 0: the panel's reset; 1 vddi, 2 vsp, 3 vsn */
static const char * const line_names[] = { "reset", "vddi", "vsp", "vsn" };
static int lines[4] = { 1, 1, 1, 1 };	/* as LK leaves them */

static int fake_gpio_set(struct gpio_chip *gc, unsigned int i, int val)
{
	if (lines[i] == !!val)
		return 0;
	lines[i] = !!val;
	dsi_log_time();
	dsi_log("%s %d\n", line_names[i], !!val);
	if (i == 0) {
		dsi.in_reset = !val;
		chip_reset();
	}
	return 0;
}

static int fake_gpio_get(struct gpio_chip *gc, unsigned int i)
{
	return lines[i];
}

static int fake_gpio_dir(struct gpio_chip *gc, unsigned int i)
{
	return GPIO_LINE_DIRECTION_OUT;
}

static int fake_gpio_out(struct gpio_chip *gc, unsigned int i, int val)
{
	return fake_gpio_set(gc, i, val);
}

static struct gpio_chip fake_gpio = {
	.label = "fake-a13",
	.owner = THIS_MODULE,
	.base = -1,
	.ngpio = 4,
	.get_direction = fake_gpio_dir,
	.direction_output = fake_gpio_out,
	.get = fake_gpio_get,
	.set = fake_gpio_set,
	.can_sleep = true,
};

/* --- debugfs -------------------------------------------------------------- */

/* "report HEX...": the payload; its sum of 0 is added; then the interrupt */
static int fake_report(const char *arg, bool good_sum)
{
	unsigned int irq = irq_find_mapping(chip.domain, 0);
	u8 buf[108] = { }, sum = 0;
	int i;

	for (i = 0; i < 64 && arg[0] && arg[1]; i++, arg += 2)
		if (hex2bin(&buf[i], arg, 1))
			break;
	for (i = 0; i < 64; i++)
		sum += buf[i];
	buf[64] = good_sum ? -sum : 1 - sum;
	mutex_lock(&chip.lock);
	if (chip.running)
		memcpy(chip.mem + EVENTS, buf, sizeof(buf));
	mutex_unlock(&chip.lock);
	if (!irq)
		return -ENXIO;

	return irq_set_irqchip_state(irq, IRQCHIP_STATE_PENDING, true);
}

static int fake_command(char *cmd)
{
	unsigned int val;

	if (!strncmp(cmd, "report ", 7))
		return fake_report(cmd + 7, true);
	if (!strncmp(cmd, "badsum ", 7))
		return fake_report(cmd + 7, false);
	if (!strcmp(cmd, "watchdog")) {	/* the chip reset itself */
		chip_reset();
		mutex_lock(&chip.lock);
		chip.wdt = true;
		mutex_unlock(&chip.lock);
		return 0;
	}
	if (!strcmp(cmd, "irq"))
		return irq_set_irqchip_state(irq_find_mapping(chip.domain, 0),
					     IRQCHIP_STATE_PENDING, true);
	if (sscanf(cmd, "fail_starts %u", &val) == 1) {
		chip.fail_starts = val;
		return 0;
	}
	if (sscanf(cmd, "spi_errors %u", &val) == 1) {
		chip.spi_errors = val;
		return 0;
	}
	if (sscanf(cmd, "dsi_fail_after %d", &dsi.fail_after) == 1)
		return 0;
	if (!strncmp(cmd, "panel ", 6)) {
		if (!dsi.dev)
			return -ENODEV;
		if (!dsi.panel)
			dsi.panel = of_drm_find_panel(dsi.dev->dev.of_node);
		if (IS_ERR(dsi.panel))
			return PTR_ERR(dsi.panel);
		dsi.len = 0;
		dsi.log[0] = 0;
		dsi.last = ktime_get();
		if (cmd[6] == '1')
			drm_panel_prepare(dsi.panel);
		else
			drm_panel_unprepare(dsi.panel);
		return 0;
	}

	return -EINVAL;
}

static ssize_t cmd_write(struct file *file, const char __user *ubuf,
			 size_t len, loff_t *pos)
{
	char *buf;
	int ret;

	buf = memdup_user_nul(ubuf, min_t(size_t, len, 255));
	if (IS_ERR(buf))
		return PTR_ERR(buf);
	ret = fake_command(strim(buf));
	kfree(buf);

	return ret ?: len;
}

static const struct file_operations cmd_fops = {
	.owner = THIS_MODULE,
	.write = cmd_write,
};

static int state_show(struct seq_file *s, void *unused)
{
	mutex_lock(&chip.lock);
	seq_printf(s, "running=%d starts=%u bad_crc=%u bad_use=%u reads=%u page=%05x dsi=%d\n",
		   chip.running, chip.starts, chip.bad_crc, chip.bad_use,
		   chip.reads, chip.page, !!dsi.dev);
	mutex_unlock(&chip.lock);
	return 0;
}
DEFINE_SHOW_ATTRIBUTE(state);

static int log_show(struct seq_file *s, void *unused)
{
	seq_write(s, dsi.log, dsi.len);
	return 0;
}
DEFINE_SHOW_ATTRIBUTE(log);

/* the SRAM, to compare with the firmware file */
static struct debugfs_blob_wrapper sram_blob;

/* --- the devices ---------------------------------------------------------- */

static int fake_spi_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct spi_controller *ctlr;

	chip.domain = devm_irq_domain_create_sim(dev, dev_fwnode(dev), 1);
	if (IS_ERR(chip.domain))
		return PTR_ERR(chip.domain);
	ctlr = devm_spi_alloc_host(dev, 0);
	if (!ctlr)
		return -ENOMEM;
	ctlr->dev.of_node = dev->of_node;
	ctlr->num_chipselect = 1;
	ctlr->mode_bits = SPI_MODE_X_MASK;
	ctlr->bits_per_word_mask = SPI_BPW_MASK(8);
	ctlr->transfer_one_message = fake_transfer;

	return devm_spi_register_controller(dev, ctlr);
}

static int fake_dsi_probe(struct platform_device *pdev)
{
	int ret;

	fake_gpio.parent = &pdev->dev;
	ret = devm_gpiochip_add_data(&pdev->dev, &fake_gpio, NULL);
	if (ret)
		return ret;
	dsi.host.dev = &pdev->dev;
	dsi.host.ops = &fake_dsi_ops;

	return mipi_dsi_host_register(&dsi.host);
}

static const struct of_device_id fake_spi_match[] = {
	{ .compatible = "test,fake-nt36672c-spi" }, { }
};
static struct platform_driver fake_spi_driver = {
	.probe = fake_spi_probe,
	.driver = { .name = "fake-nt36672c-spi", .of_match_table = fake_spi_match,
		    .suppress_bind_attrs = true },
};

static const struct of_device_id fake_dsi_match[] = {
	{ .compatible = "test,fake-dsi" }, { }
};
static struct platform_driver fake_dsi_driver = {
	.probe = fake_dsi_probe,
	.driver = { .name = "fake-dsi", .of_match_table = fake_dsi_match,
		    .suppress_bind_attrs = true },
};

static int __init fake_init(void)
{
	mutex_init(&chip.lock);
	chip.mem = vzalloc(SRAM);
	dsi.log = vzalloc(LOG);
	if (!chip.mem || !dsi.log)
		return -ENOMEM;
	chip.id0 = 0x0c;
	dsi.fail_after = -1;
	chip_reset();
	dir = debugfs_create_dir("fake-a13", NULL);
	debugfs_create_file("cmd", 0200, dir, NULL, &cmd_fops);
	debugfs_create_file("state", 0400, dir, NULL, &state_fops);
	debugfs_create_file("dsi_log", 0400, dir, NULL, &log_fops);
	debugfs_create_u8("id0", 0600, dir, &chip.id0);
	sram_blob.data = chip.mem;
	sram_blob.size = SRAM;
	debugfs_create_blob("sram", 0400, dir, &sram_blob);
	platform_driver_register(&fake_spi_driver);
	return platform_driver_register(&fake_dsi_driver);
}
subsys_initcall(fake_init);
