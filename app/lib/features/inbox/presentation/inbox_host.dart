import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/token_store.dart';
import '../data/inbox_notifier.dart';

/// Keeps the inbox connected (`GET /inbox`, then `/events`) while the app is paired.
/// Wrap whatever shell shows once there are [creds]; sign-out removes it and so stops it.
class InboxHost extends ConsumerStatefulWidget {
  const InboxHost({super.key, required this.creds, required this.child});
  final Creds creds;
  final Widget child;

  @override
  ConsumerState<InboxHost> createState() => _InboxHostState();
}

class _InboxHostState extends ConsumerState<InboxHost> {
  late final InboxNotifier _inbox = ref.read(inboxProvider.notifier);

  @override
  void initState() {
    super.initState();
    // Not in this build pass: starting writes provider state.
    Future.microtask(() {
      if (mounted) _inbox.start(widget.creds);
    });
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
