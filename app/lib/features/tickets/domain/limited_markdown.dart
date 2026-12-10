// Safe rendering of ticket text (proposal 75 G6). Ticket text is typed by strangers on
// Discord, so it is data: invisible characters are stripped, only a small markdown subset
// is understood (bold, italic, inline code, fenced code, bullet and numbered lists), and
// everything else stays plain text. Links are bare http/https URLs shown as their own
// text; opening one is the caller's job, after a confirm dialog. No images, no HTML.

/// Zero-width, bidi-control, invisible formatting, C0/C1 control (except tab and newline)
/// and Unicode tag characters. Mirrors the daemon's cleaner (tickets.ts `INVISIBLE`).
final RegExp _hidden = RegExp(
  r'[\u0000-\u0008\u000b-\u001f\u007f-\u009f­͏؜ᅟᅠ឴឵᠋-᠏'
  r'​-‏ -  -⁯ㅤ︀-️﻿ﾠ￹-￻]|[\u{e0000}-\u{e0fff}]',
  unicode: true,
);

/// [s] without invisible and bidi-control characters. Newlines and tabs stay.
String stripHidden(String s) => s.replaceAll(_hidden, '');

/// Same, and collapsed to one line: for titles and other single-line text.
String cleanLine(String s) => stripHidden(s).replaceAll(RegExp(r'\s+'), ' ').trim();

/// Hard cap on what is parsed; the daemon stores at most 8000 characters per message.
const maxMarkdownChars = 20000;
const _maxDepth = 3;

/// A run of text with one style. [url] is set only for an http/https link.
class MdSpan {
  const MdSpan(this.text, {this.bold = false, this.italic = false, this.code = false, this.url});
  final String text;
  final bool bold;
  final bool italic;
  final bool code;
  final String? url;

  @override
  bool operator ==(Object other) =>
      other is MdSpan && other.text == text && other.bold == bold && other.italic == italic && other.code == code && other.url == url;

  @override
  int get hashCode => Object.hash(text, bold, italic, code, url);

  @override
  String toString() => 'MdSpan($text${bold ? ' b' : ''}${italic ? ' i' : ''}${code ? ' c' : ''}${url != null ? ' link' : ''})';
}

sealed class MdBlock {
  const MdBlock();
}

class MdParagraph extends MdBlock {
  const MdParagraph(this.spans);
  final List<MdSpan> spans;
}

class MdCodeBlock extends MdBlock {
  const MdCodeBlock(this.text);
  final String text;
}

class MdList extends MdBlock {
  const MdList({required this.ordered, required this.items});
  final bool ordered;
  final List<List<MdSpan>> items;
}

/// Only these schemes are ever tappable.
bool isTappableUrl(String url) {
  final u = Uri.tryParse(url);
  return u != null && (u.scheme == 'http' || u.scheme == 'https') && u.host.isNotEmpty;
}

final RegExp _bullet = RegExp(r'^\s{0,3}[-*+]\s+(.*)$');
final RegExp _numbered = RegExp(r'^\s{0,3}\d{1,9}[.)]\s+(.*)$');
final RegExp _url = RegExp(r'https?://[^\s<>"`]+', caseSensitive: false);

// Parsed text, most recent last: a timeline row that scrolls away and back is not parsed again.
final _memo = <String, List<MdBlock>>{};
const _memoMax = 64;

/// [parseLimitedMarkdown] with a small cache keyed by the text itself.
List<MdBlock> parseLimitedMarkdownCached(String text) {
  final hit = _memo.remove(text);
  final blocks = hit ?? parseLimitedMarkdown(text);
  _memo[text] = blocks;
  if (_memo.length > _memoMax) _memo.remove(_memo.keys.first);
  return blocks;
}

List<MdBlock> parseLimitedMarkdown(String input) {
  var text = stripHidden(input.length > maxMarkdownChars ? input.substring(0, maxMarkdownChars) : input).replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  final blocks = <MdBlock>[];
  final para = <String>[];
  List<List<MdSpan>>? list;
  var ordered = false;

  void flushPara() {
    if (para.isNotEmpty) blocks.add(MdParagraph(_inline(para.join('\n'))));
    para.clear();
  }

  void flushList() {
    if (list != null) blocks.add(MdList(ordered: ordered, items: list!));
    list = null;
  }

  final lines = text.split('\n');
  for (var i = 0; i < lines.length; i++) {
    final line = lines[i];
    if (line.trimLeft().startsWith('```')) {
      flushPara();
      flushList();
      final code = <String>[];
      i++;
      while (i < lines.length && !lines[i].trimLeft().startsWith('```')) {
        code.add(lines[i]);
        i++;
      }
      blocks.add(MdCodeBlock(code.join('\n')));
      continue;
    }
    final b = _bullet.firstMatch(line);
    final n = b == null ? _numbered.firstMatch(line) : null;
    if (b != null || n != null) {
      flushPara();
      final isOrdered = n != null;
      if (list != null && ordered != isOrdered) flushList();
      ordered = isOrdered;
      (list ??= []).add(_inline((b ?? n)!.group(1)!));
      continue;
    }
    flushList();
    if (line.trim().isEmpty) {
      flushPara();
    } else {
      para.add(line);
    }
  }
  flushPara();
  flushList();
  return blocks;
}

List<MdSpan> _inline(String s) {
  final out = <MdSpan>[];
  var i = 0;
  var nl = -2; // next newline at or after the last opener; -1 = none (cached, so the scan stays linear)
  while (i < s.length) {
    final open = s.indexOf('`', i);
    if (open < 0) break;
    final close = s.indexOf('`', open + 1);
    if (nl != -1 && nl < open + 1) nl = s.indexOf('\n', open + 1);
    if (close < 0 || (nl >= 0 && nl < close) || close == open + 1) {
      // No closing backtick on this line: the rest up to it is plain.
      out.addAll(_emphasis(s.substring(i, open + 1), 0, false, false));
      i = open + 1;
      continue;
    }
    if (open > i) out.addAll(_emphasis(s.substring(i, open), 0, false, false));
    out.add(MdSpan(s.substring(open + 1, close), code: true));
    i = close + 1;
  }
  if (i < s.length) out.addAll(_emphasis(s.substring(i), 0, false, false));
  return _merge(out);
}

bool _isSpace(String c) => c.trim().isEmpty;
final RegExp _wordChar = RegExp(r'[\p{L}\p{N}]', unicode: true);
bool _isWord(String c) => _wordChar.hasMatch(c);

/// Bold (`**`), italic (`*` or `_`); an unmatched marker is literal text. Nesting is cut at
/// [_maxDepth] so hostile input cannot recurse deeply.
List<MdSpan> _emphasis(String s, int depth, bool bold, bool italic) {
  if (depth >= _maxDepth) return _links(s, bold, italic);
  final out = <MdSpan>[];
  var plain = StringBuffer();
  void flush() {
    if (plain.isEmpty) return;
    out.addAll(_links(plain.toString(), bold, italic));
    plain = StringBuffer();
  }

  // Valid close positions per marker, found by one scan each (and only if that marker opens
  // something), so a long run of unmatched openers stays linear.
  final closers = <String, List<int>>{};
  List<int> closersOf(String mark) => closers.putIfAbsent(mark, () {
        final pos = <int>[];
        for (var p = s.indexOf(mark); p >= 0; p = s.indexOf(mark, p + 1)) {
          if (p == 0 || _isSpace(s[p - 1])) continue;
          if (mark[0] == '_' && p + mark.length < s.length && _isWord(s[p + mark.length])) continue;
          pos.add(p);
        }
        return pos;
      });
  // First valid close strictly after [start], or -1.
  int closeAfter(String mark, int start) {
    final pos = closersOf(mark);
    var lo = 0, hi = pos.length;
    while (lo < hi) {
      final mid = (lo + hi) >> 1;
      if (pos[mid] > start) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    return lo < pos.length ? pos[lo] : -1;
  }

  var i = 0;
  while (i < s.length) {
    final c = s[i];
    if (c == '*' || c == '_') {
      final dbl = i + 1 < s.length && s[i + 1] == c;
      final mark = dbl ? c + c : c;
      final start = i + mark.length;
      // `_` only opens at a word boundary (snake_case stays literal).
      final okOpen = start < s.length && !_isSpace(s[start]) && (c == '*' || i == 0 || !_isWord(s[i - 1]));
      if (okOpen) {
        final close = closeAfter(mark, start);
        if (close > 0) {
          flush();
          out.addAll(_emphasis(s.substring(start, close), depth + 1, bold || dbl, italic || !dbl));
          i = close + mark.length;
          continue;
        }
      }
      plain.write(mark);
      i += mark.length;
      continue;
    }
    plain.write(c);
    i++;
  }
  flush();
  return out;
}

/// Bare http/https URLs become link spans whose text is the URL itself; the rest is text.
List<MdSpan> _links(String s, bool bold, bool italic) {
  final out = <MdSpan>[];
  var i = 0;
  for (final m in _url.allMatches(s)) {
    var url = m.group(0)!;
    // Trailing sentence punctuation and unbalanced closers are not part of the URL.
    while (url.isNotEmpty && '.,;:!?\'"'.contains(url[url.length - 1])) {
      url = url.substring(0, url.length - 1);
    }
    final hasParen = url.contains('('), hasBracket = url.contains('[');
    while (url.isNotEmpty && (url.endsWith(')') && !hasParen || url.endsWith(']') && !hasBracket)) {
      url = url.substring(0, url.length - 1);
    }
    if (!isTappableUrl(url)) continue;
    if (m.start > i) out.add(MdSpan(s.substring(i, m.start), bold: bold, italic: italic));
    out.add(MdSpan(url, bold: bold, italic: italic, url: url));
    i = m.start + url.length;
  }
  if (i < s.length) out.add(MdSpan(s.substring(i), bold: bold, italic: italic));
  return out;
}

List<MdSpan> _merge(List<MdSpan> spans) {
  final out = <MdSpan>[];
  for (final s in spans) {
    if (s.text.isEmpty) continue;
    final last = out.isEmpty ? null : out.last;
    if (last != null && last.url == null && s.url == null && last.bold == s.bold && last.italic == s.italic && last.code == s.code) {
      out[out.length - 1] = MdSpan(last.text + s.text, bold: s.bold, italic: s.italic, code: s.code);
    } else {
      out.add(s);
    }
  }
  return out;
}
