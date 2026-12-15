# SPDX-License-Identifier: GPL-2.0-or-later
# The A13's power figures for «Батарея» (batterylib.py), all of them our
# own: measured on this phone with its battery gauge under our kernel,
# derived from our own device tree, or estimated (said so). Each figure is
# a battery current in mA at the cell (about 3.85 V), unless it says W.
#
# How the figures are used: the energy of a stretch of time is modelled
# from what the phone did (asleep, awake with the screen off, the screen on
# at a brightness, CPU seconds at the clusters' frequencies); the gauge's
# measured charge is the total, and the model only splits it. A model sum
# above the measured charge is scaled down to it; a sum below it leaves the
# rest to «Система». `a13-battery-report --fit` fits the first four figures
# to the phone's own recorded windows (least squares, pulled towards these
# values): its numbers are the way to refine the estimates below.

# Asleep (s2idle, a13-sleepd), Wi-Fi in power save, the modem registered:
# 17 mA. Measured 12-08 (SLEEP data/seg-1208, settings M1 and M2: the
# charge over 6 segments of 8 min each, least squares asleep vs awake;
# the gauge counts in 2.3 mAh steps, so +-5 mA).
ASLEEP_MA = 17.0

# Awake with the screen off and nothing to do (no deep CPU idle on
# mainline: the "phone does not sleep" cost): 112 mA. Measured 12-06
# (SLEEP notes, baseline: about 0.45 W at 4.0 V, CPU about 3.5 % of one
# core in all; that CPU share is under 1 mA, left in this figure).
AWAKE_DARK_MA = 112.0

# The screen on, over the awake floor above, at the lowest backlight: the
# panel (Himax HX83112F) and its bias supplies, the display pipeline and
# GNOME Shell's composition. 40 mA: an estimate, not measured.
SCREEN_BASE_MA = 40.0

# The backlight at full brightness, over the screen's base: derived from
# our device tree (patch 0074): the LM36274/KTZ8864 drives two LED strings
# with a code of at most 1555 of 2047 (Samsung's kernel never sets more);
# at 30 mA full scale a string (the chip's maximum; assumed) that is 45.6 mA
# in the LEDs; assumed about 21 V a string (7 white LEDs), the boost
# converter about 85 % efficient: 45.6 mA * 21 V / 0.85 / 3.85 V = 290 mA.
# The LED current follows the brightness code linearly (PWM at full duty).
BACKLIGHT_FULL_MA = 290.0

# The CPU: the kernel's energy model from our device tree (patch 0078): a
# busy core takes C * f * V^2 (C the dynamic-power-coefficient in uW per
# MHz per V^2, f in MHz, V in volts), read from the live device tree. The
# figures here are the same values, for a device tree without them.
CPU_CLUSTERS = {
    # cpus, C, (MHz, mV) operating points
    'little': ((0, 1, 2, 3, 4, 5), 100,
               ((500, 650), (774, 675), (850, 700), (900, 718), (950, 731), (999, 743),
                (1050, 762), (1100, 775), (1175, 800), (1275, 831), (1325, 843),
                (1375, 856), (1450, 881), (1500, 893), (1625, 931), (1800, 1006))),
    'big': ((6, 7), 280,
            ((850, 675), (909, 700), (998, 731), (1087, 768), (1176, 800), (1295, 843),
             (1354, 868), (1443, 900), (1532, 931), (1621, 968), (1710, 1000),
             (1800, 1031), (1850, 1050), (1900, 1062), (1950, 1075), (2000, 1087))),
}
# The CPU supplies (VPROC11/12 of the PMIC, buck converters): about 85 %
# efficient (an estimate).
BUCK_EFFICIENCY = 0.85

# The cell's nominal voltage, when the gauge gives none.
NOMINAL_V = 3.85

# The battery's capacity when the gauge gives none (the A13's marketed
# 5000 mAh).
DESIGN_MAH = 5000.0
