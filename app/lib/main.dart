import 'dart:async';
import 'dart:io';
import 'dart:ui' show PlatformDispatcher;

import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:receive_sharing_intent/receive_sharing_intent.dart';

import 'core/app_log.dart';
import 'core/desktop_window.dart';
import 'core/platform.dart';
import 'core/providers.dart';
import 'core/theme.dart';
import 'core/token_store.dart';
import 'core/theme_controller.dart';
import 'core/widgets.dart';
import 'features/chat/presentation/share_image_screen.dart';
import 'features/chat/presentation/chat_screen.dart';
import 'features/dashboard/presentation/dashboard_screen.dart';
import 'features/dashboard/presentation/desktop_shell.dart';
import 'features/editor/window/editor_window_app.dart';
import 'features/inbox/domain/inbox_item.dart';
import 'features/inbox/data/inbox_notifier.dart' show inboxWindowProvider;
import 'features/inbox/presentation/inbox_host.dart';
import 'features/inbox/presentation/inbox_nav.dart';
import 'features/notifications/data/push_service.dart';
import 'features/pairing/presentation/pairing_screen.dart';
import 'features/phone/presentation/phone_shell.dart';
import 'features/sessions/data/session_api.dart';
import 'features/sessions/domain/session.dart';
import 'features/terminal/presentation/terminal_screen.dart';
import 'features/update/presentation/update_banner.dart';
import 'core/errors.dart';

Future<void> main(List<String> args) async {
  WidgetsFlutterBinding.ensureInitialized();
  // Client error log (Settings → Copy logs): uncaught framework/async errors.
  await AppLog.init();
  final prevOnError = FlutterError.onError;
  FlutterError.onError = (d) {
    AppLog.error('flutter: ${d.exceptionAsString()}');
    prevOnError?.call(d);
  };
  PlatformDispatcher.instance.onError = (e, st) {
    AppLog.error('uncaught: $e\n$st');
    return false; // keep default handling (console)
  };
  // The Windows editor window (proposal 62): same exe, no push, no update checks.
  if (args.contains('--editor')) {
    await runEditorWindow();
    return;
  }
  // Desktop window plugin: real focus for the inbox and the toast-tap raise. After the
  // editor branch: that window is its own process and never touches it.
  await initDesktopWindow();
  // Push (ADR 0013): FCM + local notifications. Fail-soft — never blocks startup.
  await PushService.init();
  // Phones are portrait-only (proposal 54); tablets and desktop rotate freely.
  if (isMobile) {
    final view = WidgetsBinding.instance.platformDispatcher.views.first;
    if (isPhone(view.physicalSize / view.devicePixelRatio)) {
      await SystemChrome.setPreferredOrientations([DeviceOrientation.portraitUp]);
    }
  }
  runApp(ProviderScope(
    overrides: [if (appWindow != null) inboxWindowProvider.overrideWithValue(appWindow)],
    child: const VibeMobileApp(),
  ));
}

class VibeMobileApp extends ConsumerStatefulWidget {
  const VibeMobileApp({super.key});

  @override
  ConsumerState<VibeMobileApp> createState() => _VibeMobileAppState();
}

class _VibeMobileAppState extends ConsumerState<VibeMobileApp> {
  var _navKey = GlobalKey<NavigatorState>();
  final _messengerKey = GlobalKey<ScaffoldMessengerState>();
  StreamSubscription<List<SharedMediaFile>>? _shareSub;

  @override
  void initState() {
    super.initState();
    if (isMobile) {
      // Warm: a share arrives while the app is already running.
      _shareSub = ReceiveSharingIntent.instance.getMediaStream().listen(_handleShare, onError: (_) {});
      // Cold: the app was launched by the share itself.
      ReceiveSharingIntent.instance.getInitialMedia().then((media) {
        _handleShare(media);
        ReceiveSharingIntent.instance.reset();
      });
    }
    // Notification tap → that session's chat (a cold-start tap is held until now).
    PushService.onOpenSession = _openSession;
    PushService.onOpenItem = _openInboxItem;
  }

  /// Old `{type, sessionId}` push tap → that session.
  Future<void> _openSession(String sessionId) async {
    final creds = await ref.read(tokenStoreProvider).read();
    if (creds == null) return;
    final s = await SessionApi(dioFor(creds)).get(sessionId).catchError((_) => null);
    if (s == null || s.kind != 'claude') return;
    await _awaitShell();
    _showSession(creds, s);
  }

  /// A tap that launched the app arrives before the shell is built: wait a moment for it.
  Future<void> _awaitShell() async {
    for (var i = 0; i < 30 && DesktopNav.openSession == null && PhoneNav.openSession == null; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
  }

  /// A session lands in the desktop workspace tab or the phone shell; only with neither
  /// on screen (not paired yet, a pushed route above) does it push a route.
  void _showSession(Creds creds, Session s) {
    if (DesktopNav.openSession?.call(s) ?? false) return;
    final phone = PhoneNav.openSession;
    if (phone != null) return phone(s);
    final Widget screen = s.kind == 'claude' ? ChatScreen(creds: creds, session: s) : TerminalScreen(creds: creds, session: s);
    _navKey.currentState?.push(sharedAxisRoute(screen));
  }

  /// Notification tap on an inbox row → its target, via the same helper the Inbox uses.
  Future<void> _openInboxItem(InboxItem item) async {
    final creds = await ref.read(tokenStoreProvider).read();
    if (creds == null) return;
    final projects = await SessionApi(dioFor(creds)).projects().catchError((_) => <Project>[]);
    await _awaitShell();
    final ctx = _navKey.currentState?.overlay?.context; // below the Navigator, so pushes work
    if (ctx == null || !ctx.mounted) return;
    await openInboxTarget(
      ctx,
      creds,
      item,
      projects: projects,
      sessions: const [],
      openSession: (s) => _showSession(creds, s),
      openProject: (p) {
        if (DesktopNav.openProjects?.call() ?? false) return;
        PhoneNav.openProject?.call(p);
      },
    );
  }

  /// Route a share into a session picker: images attach to the chat, other files
  /// (file/video) upload into the session's project root; text/url shares are
  /// ignored. Drops the share with a nudge if unpaired — a share can't reach a
  /// session without creds.
  Future<void> _handleShare(List<SharedMediaFile> media) async {
    final bytes = <Uint8List>[];
    final files = <File>[];
    for (final m in media) {
      if (m.type == SharedMediaType.text || m.type == SharedMediaType.url) continue;
      final f = File(m.path);
      if (!f.existsSync()) continue; // temp file vanished — skip it
      if (m.type == SharedMediaType.image) {
        try {
          bytes.add(await f.readAsBytes());
        } catch (_) {}
      } else {
        files.add(f);
      }
    }
    if (bytes.isEmpty && files.isEmpty) return;

    final creds = await ref.read(tokenStoreProvider).read();
    if (creds == null) {
      _messengerKey.currentState?.showSnackBar(
        const SnackBar(content: Text('Pair VibeMobile first to share files.')),
      );
      return;
    }
    _navKey.currentState?.push(
      sharedAxisRoute(ShareImageScreen(creds: creds, imageBytes: bytes, files: files)),
    );
  }

  /// Mouse back/forward on desktop (proposal 55): back first pops any pushed
  /// route, else steps the shell's rail history; forward steps the shell.
  void _onPointerDown(PointerDownEvent event) {
    if (!DesktopShell.isDesktopPlatform) return;
    if (event.buttons & kBackMouseButton != 0) {
      final nav = _navKey.currentState;
      if (nav != null && nav.canPop()) {
        nav.maybePop();
      } else {
        DesktopNav.back?.call();
      }
    } else if (event.buttons & kForwardMouseButton != 0) {
      DesktopNav.forward?.call();
    }
  }

  @override
  void dispose() {
    _shareSub?.cancel();
    PushService.onOpenSession = null;
    PushService.onOpenItem = null;
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    // Lab build's Compare switch (proposal 84): the pre-L1 look. Flutter can't
    // animate between the two looks' text styles, so a flip rebuilds the app
    // (fresh navigator) instead of animating; it lands back on the home screen.
    final classic = ref.watch(useClassicThemeProvider);
    ref.listen(useClassicThemeProvider, (_, _) => _navKey = GlobalKey<NavigatorState>());
    return MaterialApp(
      key: ValueKey(classic),
      title: 'VibeMobile',
      navigatorKey: _navKey,
      scaffoldMessengerKey: _messengerKey,
      theme: classic ? AppTheme.classic(Brightness.light) : AppTheme.light,
      darkTheme: classic ? AppTheme.classic(Brightness.dark) : AppTheme.dark,
      themeMode: ref.watch(themeModeProvider),
      home: const _Root(),
      builder: (context, child) => Listener(
        onPointerDown: _onPointerDown,
        child: AppTheme.capToastWidth(context, child),
      ),
    );
  }
}

/// Routes on credential presence: paired → session list, else → pairing.
/// `credsProvider` re-evaluates after pair/sign-out (`ref.invalidate`).
/// Paired + desktop platform (or a wide window) → [DesktopShell]; otherwise
/// the phone dashboard.
class _Root extends ConsumerWidget {
  const _Root();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final creds = ref.watch(credsProvider);
    return creds.when(
      data: (c) {
        if (c == null) return const PairingScreen();
        return UpdateHost(
          child: InboxHost(
            creds: c,
            child: DesktopShell.shown(context)
                ? DesktopShell(creds: c)
                // Phones get the Discord-style shell (proposal 54); narrow tablets the dashboard.
                : isPhone(MediaQuery.sizeOf(context))
                    ? PhoneShell(creds: c)
                    : DashboardScreen(creds: c),
          ),
        );
      },
      loading: () => const Scaffold(body: Center(child: CircularProgressIndicator())),
      // Reading saved creds failed: say so plainly and offer another try (proposal 70 C10).
      error: (e, _) => Scaffold(
        body: Center(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Text(friendlyError(e)),
            const SizedBox(height: 12),
            FilledButton(onPressed: () => ref.invalidate(credsProvider), child: const Text('Retry')),
          ]),
        ),
      ),
    );
  }
}
