// SPDX-License-Identifier: GPL-2.0-or-later
// a13-asr: the assistant's speech-to-text helper. One process keeps the model
// loaded while the assistant window is open, so an utterance costs only the
// decode, not the load.
//
//   a13-asr --engine whisper|parakeet -m MODEL [-t N] [--cpus LIST] [-l ru]
//           [--beam N] [--ac auto|0|N] [--no-fa] [--once WAV]
//
// Without --once it serves requests on stdin, one per line:
//   <path to a 16 kHz mono S16 WAV>     -> "OK <decode ms> <text>"
//                                        or "ERR <reason>"
//   (empty line or EOF)                 -> exit
// and prints "READY <load ms>" once the model is in memory. Text is one line
// (newlines folded to spaces); nothing else goes to stdout. Logs go to
// stderr only with -v.
//
// whisper: greedy (beam 1 unless --beam), no timestamps, one segment, no
// temperature fallback, no context between utterances, non-speech tokens
// suppressed, fixed language. --ac auto sets the encoder's audio context to
// the utterance's length (50 frames per second + 64) instead of the full
// 30 s window, which is most of whisper's cost on a short command.
// parakeet: the TDT model is non-autoregressive over the real length; only
// the thread count matters.
#include "whisper.h"
#include "parakeet.h"

#include <sched.h>

#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace {

struct Opts {
    std::string engine = "whisper";
    std::string model;
    std::string lang = "ru";
    std::string cpus;
    std::string once;
    std::string ac = "auto";
    int threads = 4;
    int beam = 1;
    bool fa = true;
    bool verbose = false;
};

bool g_verbose = false;

void quiet_log(enum ggml_log_level, const char * text, void *) {
    if (g_verbose) {
        fputs(text, stderr);
    }
}

double now_ms() {
    using namespace std::chrono;
    return duration<double, std::milli>(steady_clock::now().time_since_epoch()).count();
}

uint32_t le32(const unsigned char * p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t) p[3] << 24; }
uint16_t le16(const unsigned char * p) { return p[0] | p[1] << 8; }

// A plain RIFF/WAVE reader: PCM 16-bit, mono, 16 kHz (what the recorder
// writes). Returns an empty string on success, else the reason.
std::string read_wav(const std::string & path, std::vector<float> & out) {
    FILE * f = fopen(path.c_str(), "rb");
    if (!f) {
        return "cannot open";
    }
    std::vector<unsigned char> buf;
    unsigned char tmp[65536];
    size_t n;
    while ((n = fread(tmp, 1, sizeof tmp, f)) > 0) {
        buf.insert(buf.end(), tmp, tmp + n);
    }
    fclose(f);
    if (buf.size() < 12 || memcmp(buf.data(), "RIFF", 4) != 0 || memcmp(buf.data() + 8, "WAVE", 4) != 0) {
        return "not a wav";
    }
    size_t pos = 12;
    bool fmt_ok = false;
    while (pos + 8 <= buf.size()) {
        const unsigned char * c = buf.data() + pos;
        uint32_t len = le32(c + 4);
        size_t body = pos + 8;
        if (memcmp(c, "fmt ", 4) == 0 && len >= 16 && body + 16 <= buf.size()) {
            const unsigned char * b = buf.data() + body;
            fmt_ok = le16(b) == 1 && le16(b + 2) == 1 && le32(b + 4) == 16000 && le16(b + 14) == 16;
            if (!fmt_ok) {
                return "need PCM S16 mono 16 kHz";
            }
        } else if (memcmp(c, "data", 4) == 0) {
            if (!fmt_ok) {
                return "data before fmt";
            }
            size_t end = body + len;
            if (end > buf.size() || len == 0xffffffffu) {
                end = buf.size();  // a stream writer may leave the size open
            }
            out.clear();
            out.reserve((end - body) / 2);
            for (size_t i = body; i + 1 < end; i += 2) {
                out.push_back((int16_t) le16(buf.data() + i) / 32768.0f);
            }
            return out.empty() ? "empty" : "";
        }
        pos = body + len + (len & 1);
    }
    return "no data chunk";
}

void pin(const std::string & list) {
    if (list.empty()) {
        return;
    }
    cpu_set_t set;
    CPU_ZERO(&set);
    const char * p = list.c_str();
    while (*p) {
        char * e;
        long a = strtol(p, &e, 10);
        long b = a;
        if (*e == '-') {
            b = strtol(e + 1, &e, 10);
        }
        for (long i = a; i <= b && i < CPU_SETSIZE; i++) {
            CPU_SET(i, &set);
        }
        p = *e == ',' ? e + 1 : e;
        if (e == p && *p) {
            break;
        }
    }
    if (sched_setaffinity(0, sizeof set, &set) != 0 && g_verbose) {
        perror("sched_setaffinity");
    }
}

std::string one_line(std::string s) {
    for (char & c : s) {
        if (c == '\n' || c == '\r' || c == '\t') {
            c = ' ';
        }
    }
    size_t a = s.find_first_not_of(' ');
    size_t b = s.find_last_not_of(' ');
    return a == std::string::npos ? std::string() : s.substr(a, b - a + 1);
}

// A decode that loops ("а б а б а б …") or is far longer than anyone says in
// that time: the sign of a too-short audio context with greedy decoding.
bool looks_looped(const std::string & text, size_t n_samples) {
    std::vector<std::string> w;
    size_t i = 0;
    while (i < text.size()) {
        size_t j = text.find(' ', i);
        if (j == std::string::npos) j = text.size();
        if (j > i) w.push_back(text.substr(i, j - i));
        i = j + 1;
    }
    double secs = n_samples / 16000.0;
    if (text.size() > 40 + 30 * secs) {
        return true;
    }
    for (size_t n = 1; n <= 6; n++) {
        for (size_t a = 0; a + 3 * n <= w.size(); a++) {
            bool rep = true;
            for (size_t k = 0; k < 2 * n && rep; k++) {
                rep = w[a + k] == w[a + n + k];
            }
            if (rep && (n > 1 || w[a] == w[a + 2 * n])) {
                return true;
            }
        }
    }
    return false;
}

struct Engine {
    Opts o;
    whisper_context * w = nullptr;
    parakeet_context * p = nullptr;

    bool load() {
        if (o.engine == "parakeet") {
            parakeet_context_params cp = parakeet_context_default_params();
            cp.use_gpu = false;
            p = parakeet_init_from_file_with_params(o.model.c_str(), cp);
            return p != nullptr;
        }
        whisper_context_params cp = whisper_context_default_params();
        cp.use_gpu = false;
        cp.flash_attn = o.fa;
        w = whisper_init_from_file_with_params(o.model.c_str(), cp);
        return w != nullptr;
    }

    // -> "" and the text, or the reason
    std::string run(const std::vector<float> & pcm, std::string & text) {
        text.clear();
        if (p) {
            parakeet_full_params fp = parakeet_full_default_params(PARAKEET_SAMPLING_GREEDY);
            fp.n_threads = o.threads;
            fp.no_context = true;
            if (parakeet_full(p, fp, pcm.data(), (int) pcm.size()) != 0) {
                return "decode failed";
            }
            for (int i = 0; i < parakeet_full_n_segments(p); i++) {
                text += parakeet_full_get_segment_text(p, i);
            }
            text = one_line(text);
            return "";
        }
        whisper_full_params fp = whisper_full_default_params(
            o.beam > 1 ? WHISPER_SAMPLING_BEAM_SEARCH : WHISPER_SAMPLING_GREEDY);
        fp.n_threads = o.threads;
        fp.language = o.lang.c_str();
        fp.translate = false;
        fp.no_context = true;
        fp.no_timestamps = true;
        fp.single_segment = true;
        fp.print_special = fp.print_progress = fp.print_realtime = fp.print_timestamps = false;
        fp.suppress_nst = true;
        fp.temperature_inc = 0.0f;
        fp.greedy.best_of = 1;
        fp.beam_search.beam_size = o.beam > 1 ? o.beam : 1;
        // about 3 tokens a word, 3 words a second, with room
        fp.max_tokens = 16 + (int) (pcm.size() * 12 / 16000);
        bool autoac = o.ac == "auto";
        if (autoac) {
            int frames = (int) (pcm.size() * 50 / 16000) + 64;
            fp.audio_ctx = frames < 1500 ? frames : 0;
        } else {
            fp.audio_ctx = atoi(o.ac.c_str());
        }
        for (int pass = 0; pass < 2; pass++) {
            if (whisper_full(w, fp, pcm.data(), (int) pcm.size()) != 0) {
                return "decode failed";
            }
            text.clear();
            for (int i = 0; i < whisper_full_n_segments(w); i++) {
                text += whisper_full_get_segment_text(w, i);
            }
            text = one_line(text);
            if (!autoac || fp.audio_ctx == 0 || !looks_looped(text, pcm.size())) {
                break;
            }
            if (g_verbose) {
                fprintf(stderr, "a13-asr: looped with audio_ctx %d, again with the full window\n", fp.audio_ctx);
            }
            fp.audio_ctx = 0;  // the full 30 s window, as trained
        }
        return "";
    }

    ~Engine() {
        if (w) {
            whisper_free(w);
        }
        if (p) {
            parakeet_free(p);
        }
    }
};

void usage() {
    fprintf(stderr, "usage: a13-asr --engine whisper|parakeet -m MODEL [-t N] [--cpus 0-7] [-l ru]\n"
                    "               [--beam N] [--ac auto|0|N] [--no-fa] [--once WAV] [-v]\n");
}

}  // namespace

int main(int argc, char ** argv) {
    Opts o;
    for (int i = 1; i < argc; i++) {
        std::string a = argv[i];
        auto next = [&]() -> std::string {
            if (i + 1 >= argc) {
                usage();
                exit(2);
            }
            return argv[++i];
        };
        if (a == "--engine") o.engine = next();
        else if (a == "-m") o.model = next();
        else if (a == "-t") o.threads = atoi(next().c_str());
        else if (a == "--cpus") o.cpus = next();
        else if (a == "-l") o.lang = next();
        else if (a == "--beam") o.beam = atoi(next().c_str());
        else if (a == "--ac") o.ac = next();
        else if (a == "--no-fa") o.fa = false;
        else if (a == "--once") o.once = next();
        else if (a == "-v") o.verbose = true;
        else {
            usage();
            return 2;
        }
    }
    if (o.model.empty() || (o.engine != "whisper" && o.engine != "parakeet") || o.threads < 1) {
        usage();
        return 2;
    }
    g_verbose = o.verbose;
    whisper_log_set(quiet_log, nullptr);
    parakeet_log_set(quiet_log, nullptr);
    pin(o.cpus);

    Engine e;
    e.o = o;
    double t0 = now_ms();
    if (!e.load()) {
        printf("ERR cannot load model\n");
        return 1;
    }
    double load_ms = now_ms() - t0;

    std::vector<float> pcm;
    std::string text;
    if (!o.once.empty()) {
        std::string err = read_wav(o.once, pcm);
        if (err.empty()) {
            err = e.run(pcm, text);
        }
        if (!err.empty()) {
            fprintf(stderr, "a13-asr: %s\n", err.c_str());
            return 1;
        }
        printf("%s\n", text.c_str());
        if (o.verbose) {
            fprintf(stderr, "a13-asr: load %.0f ms, total %.0f ms\n", load_ms, now_ms() - t0);
        }
        return 0;
    }

    printf("READY %.0f\n", load_ms);
    fflush(stdout);
    char line[4096];
    while (fgets(line, sizeof line, stdin)) {
        std::string path = one_line(line);
        if (path.empty()) {
            break;
        }
        double t1 = now_ms();
        std::string err = read_wav(path, pcm);
        if (err.empty()) {
            err = e.run(pcm, text);
        }
        if (err.empty()) {
            printf("OK %.0f %s\n", now_ms() - t1, text.c_str());
        } else {
            printf("ERR %s\n", err.c_str());
        }
        fflush(stdout);
    }
    return 0;
}
