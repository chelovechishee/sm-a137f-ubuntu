// SPDX-License-Identifier: GPL-2.0-or-later
// The dictated text joined to what the field has before the cursor
// (keyboardVoice.js). No imports: the PC tests run it in plain gjs.
//
// The recogniser gives a sentence: a capital, punctuation, a
// full stop. Put after text, it gets a space; continuing a sentence (the
// text before ends with no . ! ? …), its first letter is small, unless
// that word is all capitals (an abbreviation: «МТС»). At the start of the
// field, after a sentence's end or a new line, it starts with a capital.
// A web address or a search (Chrome's address bar): no full stop at the
// end and a small first letter.

// no space after these (or at the field's start)
const NO_SPACE_AFTER = /[\s([{«„“"'‘/]$/u;
const SENTENCE_END = /[.!?…]$/u;

function upperFirst(text) {
    const [first, ...rest] = [...text];
    return first.toUpperCase() + rest.join('');
}

function lowerFirst(text) {
    const word = text.match(/^\S+/u)?.[0] ?? '';
    // (an abbreviation keeps its capitals; a one-letter word does not: «Я»)
    if ([...word].length > 1 && word === word.toUpperCase() && word !== word.toLowerCase())
        return text;
    const [first, ...rest] = [...text];
    return first.toLowerCase() + rest.join('');
}

// before: the text before the cursor ('' at the start, null not known);
// text: the recogniser's; url: a web address or search field
export function joinDictated(before, text, url = false) {
    text = (text ?? '').replace(/\s+/gu, ' ').trim();
    if (!text)
        return '';
    if (url) {
        text = lowerFirst(text.replace(/[.…]+$/u, ''));
        if (!text)
            return '';
    }
    // (not known: as at the start)
    before ??= '';
    const space = before !== '' && !NO_SPACE_AFTER.test(before);
    if (!url) {
        const end = before.replace(/[ \t]+$/u, '');
        if (end === '' || end.endsWith('\n') || SENTENCE_END.test(end))
            text = upperFirst(text);
        else
            text = lowerFirst(text);
    }
    return `${space ? ' ' : ''}${text}`;
}
