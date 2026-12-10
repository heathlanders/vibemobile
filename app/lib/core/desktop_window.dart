import 'dart:async';

import 'package:window_manager/window_manager.dart';

import 'platform.dart';

/// The desktop window as the inbox sees it (docs/protocols/inbox.md): real focus for the
/// `/events` focus frame, and the raise a toast tap does. A seam so tests use a fake;
/// the one real implementation wraps `window_manager`. Windows and Linux only.
abstract class DesktopWindow {
  Future<bool> isFocused();
  Future<bool> isMinimized();
  Future<void> restore();
  Future<void> show();
  Future<void> focus();

  /// `true` when the window gains focus, `false` when it loses focus or is minimised. A
  /// restore is not a focus event (the OS may refuse the foreground), so it emits nothing.
  /// May repeat a value; consumers send only changes.
  Stream<bool> get focusChanges;
}

/// Bring the window to the front: restore it if minimised, show it, focus it.
Future<void> raiseWindow(DesktopWindow w) async {
  if (await w.isMinimized()) await w.restore();
  await w.show();
  await w.focus();
}

/// Raises the window on a toast body tap; a no-op until [initDesktopWindow] runs
/// (phone, tests). Never throws: a failed raise must not stop the target from opening.
Future<void> Function() raiseAppWindow = () async {};

/// The window of this process, set by [initDesktopWindow]; null on the phone.
DesktopWindow? appWindow;

/// Desktop only; call from `main` before `runApp`, never for the editor window. Fail-soft:
/// on any error [appWindow] stays null (the lifecycle focus path) and the raise a no-op.
Future<void> initDesktopWindow() async {
  if (!isDesktop) return;
  try {
    await windowManager.ensureInitialized();
    final w = WindowManagerWindow();
    appWindow = w;
    raiseAppWindow = () async {
      try {
        await raiseWindow(w);
      } catch (_) {}
    };
  } catch (_) {
    appWindow = null;
  }
}

class WindowManagerWindow with WindowListener implements DesktopWindow {
  WindowManagerWindow() {
    windowManager.addListener(this);
  }

  final _changes = StreamController<bool>.broadcast(sync: true);

  @override
  Stream<bool> get focusChanges => _changes.stream;

  @override
  void onWindowFocus() => _changes.add(true);

  @override
  void onWindowBlur() => _changes.add(false);

  @override
  void onWindowMinimize() => _changes.add(false);

  @override
  Future<bool> isFocused() => windowManager.isFocused();

  @override
  Future<bool> isMinimized() => windowManager.isMinimized();

  @override
  Future<void> restore() => windowManager.restore();

  @override
  Future<void> show() => windowManager.show();

  @override
  Future<void> focus() => windowManager.focus();
}
