// Proposal 84 L5b: an ongoing progress notification per running run, steps as
// segments. flutter_local_notifications (22.3) has no Notification.ProgressStyle, so a
// small Kotlin bridge in MainActivity posts them: ProgressStyle on Android 16+, a plain
// ongoing progress bar before. Fed by the status strip while the app is connected (no
// server push); only run titles and step counts leave the app.
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// One run's notification.
class LiveRun {
  const LiveRun({required this.id, required this.title, required this.text, required this.done, required this.total, required this.color});
  final String id;
  final String title;

  /// "Step 2 of 4" or "Needs you".
  final String text;
  final int done, total;

  /// ARGB, the strip's status colour.
  final int color;

  Map<String, Object> toMap() => {'id': id, 'title': title, 'text': text, 'done': done, 'total': total, 'color': color};
}

/// The platform side; faked in tests.
abstract interface class LiveUpdateBridge {
  Future<void> show(LiveRun run);
  Future<void> clear(String runId);
}

class ChannelLiveUpdateBridge implements LiveUpdateBridge {
  static const _channel = MethodChannel('vibemobile/live_updates');

  @override
  Future<void> show(LiveRun run) => _channel.invokeMethod('show', run.toMap());

  @override
  Future<void> clear(String runId) => _channel.invokeMethod('clear', {'id': runId});
}

/// Keeps the posted notifications equal to the runs last given: posts (or updates)
/// each, clears the ones that are gone.
class LiveUpdates {
  LiveUpdates(this._bridge);
  final LiveUpdateBridge _bridge;
  final _shown = <String>{};

  Future<void> sync(List<LiveRun> runs) async {
    final ids = {for (final r in runs) r.id};
    final gone = _shown.difference(ids);
    _shown
      ..removeAll(gone)
      ..addAll(ids);
    try {
      for (final r in runs) {
        await _bridge.show(r);
      }
      for (final id in gone) {
        await _bridge.clear(id);
      }
    } catch (_) {} // no notification is not worth an error
  }
}

final liveUpdateBridgeProvider = Provider<LiveUpdateBridge?>(
  (_) => !kIsWeb && defaultTargetPlatform == TargetPlatform.android ? ChannelLiveUpdateBridge() : null,
);

/// Null off Android.
final liveUpdatesProvider = Provider<LiveUpdates?>((ref) {
  final bridge = ref.watch(liveUpdateBridgeProvider);
  return bridge == null ? null : LiveUpdates(bridge);
});
