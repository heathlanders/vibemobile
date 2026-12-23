import 'dart:async';
import 'dart:math' as math;
import 'dart:ui' show FramePhase, FrameTiming;

import 'package:flutter/gestures.dart';
import 'package:flutter/widgets.dart';

import 'app_log.dart';

/// Frame times on the real machine (proposal 79 U0): one line a minute in the client log
/// (Settings → Copy logs) while the window is drawing. Numbers only, never sent anywhere.
/// build = Dart work on the UI thread, raster = GPU side, total = vsync to done.
class PerfLog {
  static const slowMs = 33;

  final _frames = <({int build, int raster, int total})>[];
  int _moves = 0;
  int _movesPeak = 0;

  void start() {
    WidgetsBinding.instance.addTimingsCallback(add);
    GestureBinding.instance.pointerRouter.addGlobalRoute((e) {
      if (e is PointerHoverEvent || e is PointerMoveEvent) _moves++;
    });
    var secs = 0;
    Timer.periodic(const Duration(seconds: 1), (_) {
      _movesPeak = math.max(_movesPeak, _moves);
      _moves = 0;
      if (++secs % 60 != 0) return;
      final line = flush();
      if (line != null) AppLog.info(line);
    });
  }

  @visibleForTesting
  void add(List<FrameTiming> timings) {
    for (final t in timings) {
      _frames.add((
        build: t.buildDuration.inMicroseconds,
        raster: t.rasterDuration.inMicroseconds,
        total: t.timestampInMicroseconds(FramePhase.rasterFinish) - t.timestampInMicroseconds(FramePhase.vsyncStart),
      ));
    }
  }

  /// The summary since the last call; null when nothing was drawn.
  @visibleForTesting
  String? flush() {
    if (_frames.isEmpty) return null;
    String stat(int Function(({int build, int raster, int total})) of) {
      final v = [for (final f in _frames) of(f)]..sort();
      String ms(int us) => (us / 1000).toStringAsFixed(1);
      return '${ms(v[v.length ~/ 2])}/${ms(v[(v.length * 0.95).floor()])}/${ms(v.last)}';
    }

    final slow = _frames.where((f) => f.total > slowMs * 1000).length;
    final line = 'perf p50/p95/max ms: build ${stat((f) => f.build)} raster ${stat((f) => f.raster)} '
        'total ${stat((f) => f.total)} frames ${_frames.length} slow $slow mouse/s $_movesPeak';
    _frames.clear();
    _movesPeak = 0;
    return line;
  }
}
