# a13-words: integration notes for the keyboard (A2k)

The engine is a separate process on the session bus. The keyboard never waits
for it: every call is fire-and-forget, the words come back in a signal, and a
late answer is simply dropped. If the service is missing, the strip stays empty
and nothing else changes.

## The service
| | |
|-|-|
| bus name | `org.a13.Words` (session bus, D-Bus activated) |
| object | `/org/a13/Words` |
| interface | `org.a13.Words1` |
| unit | `a13-words.service` (user, `Type=dbus`, never enabled) |
| binary | `/usr/libexec/a13-words`, data `/usr/share/a13-words/words.a13w` |

The first call of a session starts it (about 5 ms on the host; mmap of the
data file, nothing is read up front). It exits by itself after 15 minutes
without calls; the next call starts it again. Call `GetInfo` when the keyboard
opens, so the start is not on the first letter.

## Methods (all return nothing at once, except GetInfo)
```
Suggest(s before, s lang, u flags, u serial)
    before  the field's text before the cursor (send the last ~200 characters;
            the engine uses the last 256 bytes). It may end in the middle of a
            word (that word is completed/corrected) or after a space or
            punctuation (next-word prediction).
    lang    "ru" or "en": the keyboard's current layout. Used only when there
            is nothing typed and no context word (the start of a field).
    flags   see below
    serial  increasing; the answer carries it back
    -> signal Suggestions(u serial, as words, i autocorrect, s typed)

Learn(s word, u flags)       a finished word (see "Learning")
ForgetWord(s word)           never suggest this word again (long press on it)
Forget()                     wipe everything learned
GetInfo() -> a{sv}           version, words, learned, data, learned-file
```

## The signal
`Suggestions(u serial, as words, i autocorrect, s typed)` is sent only to the
caller (a unicast signal: other bus clients do not see it).
- `serial`: drop the signal if it is not the newest serial you sent. A burst of
  calls is coalesced: the engine answers the newest one and may skip older ones.
- `words`: 0 to 3 words, **best first**, already in the right case (the typed
  capitals, all-caps, names like «Анна», a capital at a sentence start
  unless `NO_AUTOCAP`). Show them as they are. Typed «ё» is kept.
- `autocorrect`: the index (0) of the word that replaces the typed one when the
  user ends the word with space or punctuation, or -1 for none. It is only set
  when the typed word is not a known word, the field allows correction, and the
  correction is clearly likely.
- `typed`: the current word as the engine parsed it from `before` (the letters,
  hyphens and apostrophes before the cursor). Replacing it means deleting
  `[...typed].length` characters (code points) before the cursor.

## Flags (bit mask)
| bit | name | when |
|-|-|-|
| 1 | `NO_LEARN` | password, PIN, `HIDDEN_TEXT` or `SENSITIVE_DATA` hint; also e-mail, URL, terminal |
| 2 | `NO_SUGGEST` | password and PIN: the engine answers with no words and learns nothing |
| 4 | `NO_CORRECT` | e-mail, URL, terminal, `NAME`: suggestions yes, autocorrect never |
| 8 | `NO_AUTOCAP` | the field asked for lower case (`LOWERCASE` hint) or no capitals |

Suggested mapping from `Main.inputMethod.content_purpose` / `content_hints`
(Clutter.InputContentPurpose / InputContentHintFlags):
- `PASSWORD`, `PIN`, or hints `HIDDEN_TEXT | SENSITIVE_DATA`: **do not call at
  all** and keep the strip empty. (`NO_SUGGEST | NO_LEARN` is the engine's own
  safety net if a call is made anyway.)
- `DIGITS`, `NUMBER`, `PHONE`, `DATE`, `TIME`, `DATETIME`: no strip, no calls.
- `EMAIL`, `URL`: `NO_LEARN | NO_CORRECT` (or no strip: designer's call).
- `TERMINAL`: no strip (commands are not words).
- `NAME`: `NO_CORRECT`.
- `NORMAL`, `ALPHA`: 0, plus `NO_AUTOCAP` with the `LOWERCASE` hint.

## When to call
- `Suggest` after every change of the text before the cursor: after a key's
  commit, after a deletion, after a suggestion is put in, and when the cursor
  moves (`surrounding-text-set`). Use the field's surrounding text
  (`Main.inputMethod.getSurroundingText()` gives `[text, cursor, anchor]`;
  check whether the cursor is in characters or bytes before slicing). If an app
  gives no surrounding text, keep the keyboard's own copy of what it typed in
  this field and send that.
- Never `await` in the key path: `proxy.SuggestAsync(...).catch(() => {})`.
  The answer arrives in well under a frame on the host (round trip p50 0.19 ms,
  p99 0.4 ms over D-Bus, with GJS on the other side); on the phone expect a
  few ms. Show the newest words when they come.
- `Learn(word, flags)` when the user ends a word (space, punctuation, Enter) or
  taps a suggestion: the word as it finally stands in the field (after an
  autocorrect, the corrected word). The engine counts words only; it ignores
  digits, mixed scripts, one-letter words and anything with `NO_LEARN`.

## The strip (COUNCIL-2 A2k: 3 equal slots, best in the middle)
- slot order: `words[1] | words[0] | words[2]` (the best in the middle).
- `autocorrect === 0`: mark the middle slot (bold or the accent colour): that
  word goes in on space.
- Tap on a slot: delete `typed` (its code points), commit the word and a space;
  then `Learn(word)` and a new `Suggest` (next-word prediction appears).
- Space or punctuation with `autocorrect === 0`: replace `typed` by `words[0]`,
  then the space/punctuation. Keep `{typed, word}` for one undo: a backspace
  right after puts `typed` back (and the space stays out), and then call
  `Learn(typed)` so the user's own word is learned (it will not be corrected
  again once it is known).
- Long press on a slot: offer «Не предлагать это слово» -> `ForgetWord(word)`.
- Empty `words`: the strip is empty (the edit row keeps its place, as now).

## Privacy
- The text before the cursor goes only to this process, over the user's own
  session bus; the answer is unicast. The process keeps nothing but word counts
  and drops the text right after use. It never logs text.
- The learned list is `~/.local/share/a13-words/learned.txt`: one
  `word<TAB>count` per line, plain text. Deleting the file wipes it (noticed at
  the next save); `Forget()` does the same at once. A settings entry
  «Очистить выученные слова» can call `Forget()`.

## GJS sketch
The keyboard's own (the a13-phone extension's `keyboardWordsEngine.js`,
tested by `tools/test-keyboard-engine.js`) does more: the engine comes with a
package (`a13-words-ru`) that may be installed while the session runs, so it
makes the proxy only once `/usr/libexec/a13-words` is there (no D-Bus call
before), retries GetInfo when the keyboard shows (throttled) and watches the
name's owner, so a service that appears later is used without a new login.
```js
const IFACE = `<node><interface name="org.a13.Words1">
 <method name="Suggest"><arg type="s" direction="in"/><arg type="s" direction="in"/>
  <arg type="u" direction="in"/><arg type="u" direction="in"/></method>
 <method name="Learn"><arg type="s" direction="in"/><arg type="u" direction="in"/></method>
 <method name="ForgetWord"><arg type="s" direction="in"/></method>
 <method name="Forget"/>
 <method name="GetInfo"><arg type="a{sv}" direction="out"/></method>
 <signal name="Suggestions"><arg type="u"/><arg type="as"/><arg type="i"/><arg type="s"/></signal>
</interface></node>`;
const WordsProxy = Gio.DBusProxy.makeProxyWrapper(IFACE);

// once, when the keyboard is built (async: no blocking introspection)
new WordsProxy(Gio.DBus.session, 'org.a13.Words', '/org/a13/Words', (proxy, error) => {
    if (error) return;                      // no bus: the strip stays empty
    this._words = proxy;
    this._wordsSignal = proxy.connectSignal('Suggestions', (_p, _s, [serial, words, ac, typed]) => {
        if (serial !== this._serial) return;  // a stale answer
        this._strip.show(words, ac, typed);
    });
    proxy.GetInfoAsync().catch(() => {});  // starts the service early
}, null, Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES |
    Gio.DBusProxyFlags.DO_NOT_AUTO_START_AT_CONSTRUCTION);  // calls still start it

// on every text change
this._serial = (this._serial + 1) >>> 0;
this._words?.SuggestAsync(before, lang, flags, this._serial).catch(() => {});
```
On disable: disconnect the signal (`proxy.disconnectSignal(id)`) and drop the proxy.

A complete working client is `tools/test-client.js` (run with `gjs -m`).
