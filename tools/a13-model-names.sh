# SPDX-License-Identifier: GPL-2.0-or-later
# Sourced by tools/a13-leak-check and tools/make-public-tree.sh: no text of
# ours names an AI model, its maker's model hub or its quantisation (the
# owner's rule: the phone has optional AI speech recognition, an AI
# assistant and face unlock, and the person adds the models;
# docs/publishing.md). The formats (GGUF, ggml, ONNX), OpenCV's classes
# that run a face model (FaceDetectorYN, FaceRecognizerSF), OpenCV's model
# zoo as a place to find one, and the programs we build and credit
# (llama.cpp, whisper.cpp, whisper-cli) may be named.
#
# MODEL_TERMS: NAME and a Perl regex (grep -P, case ignored, LC_ALL=C);
# written so that this file does not match itself (the [x] of a letter).
# Besides ours, a few model families nobody here uses: the list names no
# model of the project's in particular.
# MODEL_ALLOW: "GLOB NAME..." (or "GLOB *"): the code that needs an engine
# identifier (a config key, an engine's name, a file type table) and the
# engines' own programs. GLOB is matched against the path as the caller
# prints it (tree: pkg/x; package: name.deb:/files/usr/x; image:
# rootfs.img: /usr/x), so a leading * covers all three.
#
#   model_terms FILE        the NAMEs FILE matches, one line, space-separated
#   model_hit LABEL FILE    the NAMEs that MODEL_ALLOW does not allow there
MODEL_TERMS=(
	"engine-w	wh[i]sper(?!\.cpp|-cli)"
	"engine-p	par[a]keet"
	"family	qw[e]n|gem[m]a|mis[t]ral|deep[s]eek|smo[l]lm|lla[m]a[ -]?[234](?![0-9])"
	"hub	hugg[i]ngface|hf\.c[o]/"
	"quant	(?<![a-z0-9])i?q[2-8]_(?:[01]|k(?:_[sml])?)(?![a-z0-9])"
	"size	ggml-(?:t[i]ny|b[a]se|sm[a]ll|med[i]um|lar[g]e)"
	"face	yu[n]et|(?<![a-z])sf[a]ce(?![a-z])|face_(?:detection|recognition)_[a-z]+_20[0-9]{2}"
	# a journal line that hands over an engine's identifier (the code may
	# hold one; the journal must not: an engine= field of a log.info()
	# call put the name into every problem report)
	"log-engine	(?:\blog\.(?:info|exc)\(|\blogger\b)[^\n]*\beng[i]ne="
)
MODEL_ALLOW=(
	# the engines' programs, built from llama.cpp and whisper.cpp
	"*usr/lib/a13-assistant/a13-asr *"
	"*usr/lib/a13-assistant/whisper-cli *"
	"*usr/lib/a13-assistant/llama-server *"
	# the assistant's code: the engines' names, the config keys of a model
	# in the system's place, GGUF's file types
	"*usr/lib/a13-assistant/py/* engine-w engine-p quant"
	"*usr/lib/a13-assistant/a13-assistant-settings engine-w engine-p"
	"*etc/a13-assistant.conf engine-w engine-p"
	"pkg/assistant/* engine-w engine-p"
	"tools/test-a13-speech-model.py engine-w engine-p"
	# upstream bytes that match by chance, in packages we rebuild or build:
	# GNOME Settings' passphrase word list (panels/system, EFF's short
	# list, compiled in), a Breton word of Nautilus' translation, a base64
	# blob in Shotwell's publishing plugin, the compressed kernel
	"*usr/bin/gnome-control-center engine-w engine-p"
	"*usr/share/locale/br/LC_MESSAGES/nautilus.mo family"
	"*usr/lib/aarch64-linux-gnu/shotwell/plugins/builtin/libshotwell-publishing.so family"
	"*usr/lib/a13-kernel/*/kernel.gz *"
	# Ubuntu's numix-icon-theme-circle: an app's icon named after a speech
	# engine (its file name), in the file list dpkg and gtk's icon cache make
	# of it at the image's build
	"*var/lib/dpkg/info/numix-icon-theme-circle.* engine-w"
	"*usr/share/icons/Numix-Circle/icon-theme.cache engine-w"
	# databases the image's build makes from Ubuntu's packages (the
	# packages' descriptions, udev's vendor names); ours are checked in
	# the packages themselves
	"*var/lib/dpkg/status *"
	"*var/lib/dpkg/status-old *"
	"*var/cache/apt/*.bin *"
	"*usr/lib/udev/hwdb.bin *"
)

model_terms() { # file
	local t out=""
	for t in "${MODEL_TERMS[@]}"; do
		LC_ALL=C /usr/bin/grep -qaiP -e "${t#*	}" -- "$1" 2>/dev/null && out="$out ${t%%	*}"
	done
	echo "${out# }"
}

# the combined regex: a first pass over many files at once
model_regex() {
	local t re=""
	for t in "${MODEL_TERMS[@]}"; do re="$re|${t#*	}"; done
	echo "${re#|}"
}

model_hit() { # label file
	local names n a glob left=""
	names=$(model_terms "$2")
	for n in $names; do
		for a in "${MODEL_ALLOW[@]}"; do
			glob=${a%% *}
			# shellcheck disable=SC2053
			if [[ $1 == $glob ]] && [[ " ${a#* } " == *" $n "* || ${a#* } == "*" ]]; then
				continue 2
			fi
		done
		left="$left $n"
	done
	echo "${left# }"
}
