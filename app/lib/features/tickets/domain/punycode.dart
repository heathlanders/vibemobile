// Punycode (RFC 3492) for showing a link's real host: a look-alike address with non-ASCII
// letters is spelled out as `xn--...` in the link confirm dialog. Encoding only.

const _base = 36, _tMin = 1, _tMax = 26, _skew = 38, _damp = 700, _initialBias = 72, _initialN = 128;

int _adapt(int delta, int numPoints, bool first) {
  delta = first ? delta ~/ _damp : delta ~/ 2;
  delta += delta ~/ numPoints;
  var k = 0;
  while (delta > ((_base - _tMin) * _tMax) ~/ 2) {
    delta ~/= _base - _tMin;
    k += _base;
  }
  return k + (_base - _tMin + 1) * delta ~/ (delta + _skew);
}

int _digit(int d) => d < 26 ? 97 + d : 22 + d; // 0-25 a-z, 26-35 0-9

/// The Punycode form of [input] without the `xn--` prefix.
String punycodeEncode(String input) {
  final cps = input.runes.toList();
  final out = StringBuffer();
  for (final c in cps) {
    if (c < 128) out.writeCharCode(c);
  }
  final b = out.length;
  var h = b;
  if (b > 0) out.write('-');
  var n = _initialN, delta = 0, bias = _initialBias;
  while (h < cps.length) {
    var m = 0x7fffffff;
    for (final c in cps) {
      if (c >= n && c < m) m = c;
    }
    delta += (m - n) * (h + 1);
    n = m;
    for (final c in cps) {
      if (c < n) delta++;
      if (c == n) {
        var q = delta;
        for (var k = _base;; k += _base) {
          final t = k <= bias ? _tMin : (k >= bias + _tMax ? _tMax : k - bias);
          if (q < t) break;
          out.writeCharCode(_digit(t + (q - t) % (_base - t)));
          q = (q - t) ~/ (_base - t);
        }
        out.writeCharCode(_digit(q));
        bias = _adapt(delta, h + 1, h == b);
        delta = 0;
        h++;
      }
    }
    delta++;
    n++;
  }
  return out.toString();
}

/// A host with each non-ASCII label in `xn--` form (labels lower-cased first).
String hostToAscii(String host) => host
    .split('.')
    .map((l) => l.runes.any((r) => r > 127) ? 'xn--${punycodeEncode(l.toLowerCase())}' : l)
    .join('.');

final RegExp _hostPart = RegExp(r'^[A-Za-z][A-Za-z0-9+.-]*://([^/?#]*)');

/// For a URL whose host has non-ASCII characters (or percent escapes, which can hide them):
/// the host in ASCII form. Null for an all-ASCII host.
String? lookalikeHost(String url) {
  final authority = _hostPart.firstMatch(url)?.group(1);
  if (authority == null) return null;
  var host = authority.substring(authority.lastIndexOf('@') + 1);
  host = host.replaceFirst(RegExp(r':\d*$'), '');
  if (host.contains('%')) {
    try {
      host = Uri.decodeComponent(host);
    } catch (_) {
      return host; // undecodable escapes: show it as it is, with the warning
    }
  }
  return host.runes.any((r) => r > 127) ? hostToAscii(host) : null;
}
