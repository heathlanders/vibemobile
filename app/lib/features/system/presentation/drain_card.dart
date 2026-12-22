import 'dart:async';

import 'package:flutter/material.dart';

import '../../../core/errors.dart';
import '../../../core/platform.dart';
import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../chat/presentation/chat_screen.dart';
import '../../dashboard/presentation/desktop_shell.dart';
import '../../sessions/data/session_api.dart';
import '../data/drain_api.dart';
import '../domain/drain_status.dart';

/// "Restart safely" (proposal 82): start a drain, watch what is still running, cancel it.
/// It never restarts the daemon; the owner does that on the server.
class DrainCard extends StatefulWidget {
  const DrainCard({super.key, required this.creds, this.api, this.openSession});
  final Creds creds;

  /// Test seams; default to the paired daemon and the app's chat navigation.
  final DrainApi? api;
  final Future<void> Function(String sessionId)? openSession;

  static const refresh = Duration(seconds: 2);

  @override
  State<DrainCard> createState() => _DrainCardState();
}

class _DrainCardState extends State<DrainCard> with AutomaticKeepAliveClientMixin {
  late final DrainApi _api = widget.api ?? DrainApi(dioFor(widget.creds));
  DrainStatus? _status; // last good reading
  Object? _error; // set: _status is old
  bool _unsupported = false; // older daemon: no card
  bool _acting = false;
  bool _polling = false;
  bool _tickersOn = true;
  int _generation = 0; // bumped by an action, so a slower poll can't overwrite its answer
  Timer? _timer;

  // Scrolling the card out of the list must not forget the drain.
  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    _poll();
    // Only an active drain (or a failed read) needs polling.
    _timer = Timer.periodic(DrainCard.refresh, (_) {
      if (_isOnScreen() && (_status == null || _status!.active || _error != null)) _poll();
    });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _tickersOn = TickerMode.valuesOf(context).enabled;
  }

  bool _isOnScreen() {
    final life = WidgetsBinding.instance.lifecycleState;
    return mounted &&
        _tickersOn &&
        (ModalRoute.of(context)?.isCurrent ?? true) &&
        life != AppLifecycleState.hidden &&
        life != AppLifecycleState.paused;
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _poll() async {
    if (_polling || _acting) return;
    _polling = true;
    final generation = _generation;
    try {
      final s = await _api.status();
      if (mounted && generation == _generation) _apply(s);
    } catch (e) {
      if (mounted && generation == _generation) setState(() => _error = e);
    } finally {
      _polling = false;
    }
  }

  void _apply(DrainStatus? s) {
    if (s == null) _timer?.cancel();
    setState(() {
      _unsupported = s == null;
      _status = s;
      _error = null;
    });
  }

  Future<void> _act(Future<DrainStatus?> Function() call) async {
    _generation++;
    setState(() => _acting = true);
    try {
      final s = await call();
      if (mounted) _apply(s);
    } catch (e) {
      if (mounted) {
        setState(() => _error = e);
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(friendlyError(e))));
      }
    } finally {
      if (mounted) setState(() => _acting = false);
    }
  }

  Future<void> _prepare() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Prepare for restart?'),
        content: const Text('Busy chats will be asked to stop at a safe point, and automatic work pauses until you cancel or restart.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Not now')),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Prepare')),
        ],
      ),
    );
    if (ok == true && mounted) await _act(_api.start);
  }

  Future<void> _open(String sessionId) async {
    final custom = widget.openSession;
    if (custom != null) return custom(sessionId);
    final s = await SessionApi(dioFor(widget.creds)).get(sessionId).catchError((_) => null);
    if (!mounted) return;
    if (s == null || !s.canOpen) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(const SnackBar(content: Text('That session is no longer available.')));
      return;
    }
    // The workspace tab, unless this screen is itself a pushed route that would hide it.
    if (!Navigator.of(context).canPop() && (DesktopNav.openSession?.call(s) ?? false)) return;
    await Navigator.of(context).push(sharedAxisRoute(ChatScreen(creds: widget.creds, session: s)));
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final s = _status;
    if (_unsupported || (s == null && _error == null)) return const SizedBox.shrink();
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final buttonStyle = isPhone(MediaQuery.sizeOf(context)) ? const ButtonStyle(minimumSize: WidgetStatePropertyAll(Size(64, 48))) : null;
    return Card(
      margin: const EdgeInsets.only(bottom: Spacing.xl),
      child: Padding(
        padding: const EdgeInsets.all(Spacing.lg),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text('Restart safely', style: theme.textTheme.titleSmall),
          const SizedBox(height: Spacing.sm),
          if (_error != null) ...[
            Text(
              s == null ? friendlyError(_error!) : 'Old reading — ${friendlyError(_error!)}',
              style: theme.textTheme.bodySmall?.copyWith(color: scheme.error),
            ),
            const SizedBox(height: Spacing.sm),
          ],
          if (s != null && !s.active) ...[
            const Text('Ask busy chats to stop at a safe point before you restart the daemon on the server.'),
            const SizedBox(height: Spacing.md),
            Align(
              alignment: Alignment.centerLeft,
              child: FilledButton(style: buttonStyle, onPressed: _acting ? null : _prepare, child: const Text('Prepare for restart')),
            ),
          ],
          if (s != null && s.active) ..._active(context, s, buttonStyle),
        ]),
      ),
    );
  }

  List<Widget> _active(BuildContext context, DrainStatus s, ButtonStyle? buttonStyle) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final running = [
      for (final x in s.sessions)
        if (x.running) x.title,
      for (final w in s.work) w.title,
    ];
    return [
      if (s.forced) ...[
        Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Icon(Icons.warning_amber_rounded, color: scheme.error),
          const SizedBox(width: Spacing.sm),
          Expanded(
            child: Text(
              'Time ran out. Still running: ${running.join(', ')}. Restarting now cuts this work off.',
              style: TextStyle(color: scheme.error),
            ),
          ),
        ]),
        const Text('To restart anyway, restart the daemon on the server.'),
      ] else if (s.ready) ...[
        Text(_error == null ? 'Safe to restart' : 'Was safe to restart at the last check', style: theme.textTheme.titleMedium),
        const Text('Restart the daemon on the server.'),
      ] else
        const Text('Waiting for work to reach a safe point. Automatic work is paused.'),
      if (s.deadline case final d?)
        Text('Deadline: ${TimeOfDay.fromDateTime(d.toLocal()).format(context)}', style: theme.textTheme.bodySmall),
      for (final x in s.sessions)
        ListTile(
          contentPadding: EdgeInsets.zero,
          minTileHeight: 48,
          title: Text(x.title, maxLines: 2, overflow: TextOverflow.ellipsis),
          subtitle: Text(x.stateLabel),
          trailing: x.waitingOwner ? const Icon(Icons.chevron_right) : null,
          onTap: x.waitingOwner ? () => _open(x.id) : null,
        ),
      for (final w in s.work)
        ListTile(
          contentPadding: EdgeInsets.zero,
          minTileHeight: 48,
          title: Text(w.title, maxLines: 2, overflow: TextOverflow.ellipsis),
          subtitle: Text(w.stateLabel),
        ),
      Align(
        alignment: Alignment.centerLeft,
        child: OutlinedButton(style: buttonStyle, onPressed: _acting ? null : () => _act(_api.cancel), child: const Text('Cancel')),
      ),
    ];
  }
}
