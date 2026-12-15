# SPDX-License-Identifier: GPL-2.0-or-later
"""Contact lookup in the Evolution Data Server address books (the ones GNOME
Contacts and Calls use). The model only ever sees what the person said; the
name it returns is matched here, and the number never goes back to it.
Nothing is logged or cached on disk."""
import re

_ws = re.compile(r"[^0-9a-zа-я+ ]+")


def norm(s):
    return " ".join(_ws.sub(" ", (s or "").lower().replace("ё", "е")).split())


def is_number(s):
    d = re.sub(r"[\s()\-]", "", s or "")
    return bool(re.fullmatch(r"\+?\d{3,15}", d))


def clean_number(s):
    return re.sub(r"[^\d+]", "", s or "")


def load_contacts():
    """-> [(display name, [numbers])]; [] if EDS is not there"""
    try:
        import gi
        gi.require_version("EDataServer", "1.2")
        gi.require_version("EBook", "1.2")
        gi.require_version("EBookContacts", "1.2")
        from gi.repository import EBook, EBookContacts, EDataServer
    except (ImportError, ValueError):
        return []
    out = []
    try:
        reg = EDataServer.SourceRegistry.new_sync(None)
        sources = reg.list_enabled(EDataServer.SOURCE_EXTENSION_ADDRESS_BOOK)
        q = EBookContacts.BookQuery.any_field_contains("").to_string()
        for src in sources:
            try:
                book = EBook.BookClient.connect_sync(src, 5, None)
                ok, items = book.get_contacts_sync(q, None)
            except Exception:  # noqa: BLE001 - a broken book is skipped
                continue
            for c in items or []:
                tels = [a.get_value() for a in c.get_attributes(EBookContacts.ContactField.TEL)]
                tels = [t for t in tels if t]
                if not tels:
                    continue
                names = [c.get_property("full-name") or "", c.get_property("nickname") or ""]
                fn = names[0] or names[1]
                if fn:
                    out.append((fn, tels, [n for n in names if n]))
    except Exception:  # noqa: BLE001
        return []
    return out


def _tok_score(q, n):
    """3: the same word; 2: the same stem (a case ending differs: «маши» for
    «маша», «петровичу» for «петрович»); 1: a shared 3-letter start"""
    if q == n:
        return 3.0
    cp = 0
    for a, b in zip(q, n):
        if a != b:
            break
        cp += 1
    if cp >= 3 and cp >= min(len(q), len(n)) - 2 and abs(len(q) - len(n)) <= 2:
        return 2.0
    if cp >= 5:
        return 2.0
    return 1.0 if cp >= 3 else 0.0


def score(query, names):
    qt = norm(query).split()
    best = 0.0
    for name in names:
        nt = norm(name).split()
        if not nt or not qt:
            continue
        if norm(name) == norm(query):
            return 10.0
        s = sum(max((_tok_score(a, b) for b in nt), default=0) for a in qt) / len(qt)
        best = max(best, s)
    return best


def find(query, book=None):
    """-> [(name, number)], best first; a number gives itself"""
    if is_number(query):
        return [(query.strip(), clean_number(query))]
    book = load_contacts() if book is None else book
    scored = []
    for fn, tels, names in book:
        s = score(query, names)
        if s >= 1.5:
            for t in tels[:3]:
                scored.append((s, fn, clean_number(t)))
    if not scored:
        return []
    top = max(s for s, _, _ in scored)
    seen, out = set(), []
    for s, fn, t in sorted(scored, key=lambda x: -x[0]):
        if s < top - 0.5 or (fn, t) in seen:
            continue
        seen.add((fn, t))
        out.append((fn, t))
    return out[:6]
