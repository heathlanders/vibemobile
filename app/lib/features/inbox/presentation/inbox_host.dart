import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/platform.dart';
import '../../../core/token_store.dart';
import '../../notifications/data/inbox_notes.dart';
import '../../notifications/data/push_service.dart';
import '../data/inbox_notifier.dart';

/// Keeps the inbox connected (`GET /inbox`, then `/events`) while the app is paired, and
/// turns live frames into local notifications: desktop toasts while the window is
/// unfocused, and cancelling the notification of a row that was removed or read.
/// Wrap whatever shell shows once there are [creds]; sign-out removes it and so stops it.
class InboxHost extends ConsumerStatefulWidget {
  const InboxHost({super.key, required this.creds, required this.child, this.sink, this.desktop});
  final Creds creds;
  final Widget child;

  /// Test seams; the app uses [PushService.sink] and the platform.
  final InboxNoteSink? sink;
  final bool? desktop;

  @override
  ConsumerState<InboxHost> createState() => _InboxHostState();
}

class _InboxHostState extends ConsumerState<InboxHost> {
  late final InboxNotifier _inbox = ref.read(inboxProvider.notifier);
  StreamSubscription<InboxLive>? _live;

  @override
  void initState() {
    super.initState();
    _live = _inbox.live.listen(
      (e) => unawaited(
        handleLive(e, desktop: widget.desktop ?? !isMobile, sink: widget.sink ?? PushService.sink).catchError((_) {}),
      ),
    );
    // Foreground prompt notes join the session's open inbox row when there is one.
    PushService.inboxRow = (sessionId, kind) => ref
        .read(inboxProvider)
        .items
        .where((i) => i.targetKind == 'session' && i.targetId == sessionId && i.kind == kind)
        .firstOrNull;
    // Not in this build pass: starting writes provider state.
    Future.microtask(() {
      if (mounted) _inbox.start(widget.creds);
    });
  }

  @override
  void dispose() {
    _live?.cancel();
    PushService.inboxRow = null;
    super.dispose();
  }

  @override
  void didUpdateWidget(InboxHost old) {
    super.didUpdateWidget(old);
    if (old.creds.baseUrl != widget.creds.baseUrl || old.creds.token != widget.creds.token) {
      Future.microtask(() {
        if (mounted) _inbox.start(widget.creds);
      });
    }
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
