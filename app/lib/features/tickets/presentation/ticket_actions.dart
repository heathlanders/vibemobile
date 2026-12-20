import 'dart:async';

import 'package:flutter/material.dart';

import '../../../core/errors.dart';
import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../chat/presentation/chat_screen.dart';
import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';
import '../../sessions/presentation/model_picker.dart';
import '../data/ticket_api.dart';
import '../data/ticket_review_api.dart';
import '../domain/limited_markdown.dart';
import '../domain/ticket.dart';
import 'limited_markdown_view.dart';
import 'ticket_detail_screen.dart';

/// The owner's controls on a ticket (proposal 75; step C2): state buttons valid for the
/// current state, Build in chat, Make Task, the Q11 reply box, the "Task merged" ask (G1), and
/// the built chip with its evidence note, Close and Not done (proposal 85).
/// Ticket text stays data: Build starts a plan-mode session the daemon frames itself, and a Task
/// holds only what the owner typed here.
class TicketActions extends StatefulWidget {
  const TicketActions({super.key, required this.creds, required this.detail, required this.api, required this.reviewApi, required this.onChanged});
  final Creds creds;
  final TicketDetail detail;
  final TicketApi api;
  final TicketReviewApi reviewApi;

  /// Reload the detail after something changed.
  final VoidCallback onChanged;

  @override
  State<TicketActions> createState() => _TicketActionsState();
}

class _TicketActionsState extends State<TicketActions> {
  final _reply = TextEditingController();
  bool _busy = false;

  @override
  void dispose() {
    _reply.dispose();
    super.dispose();
  }

  TicketDetail get _d => widget.detail;

  void _toast(String m) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(m)));

  /// Runs [fn]; on success reloads the detail, on failure says why.
  Future<void> _run(Future<void> Function() fn, {String? done}) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await fn();
      if (done != null && mounted) _toast(done);
      widget.onChanged();
    } catch (e) {
      if (mounted) _toast(friendlyError(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _op(TicketOp o) async {
    if (o.destructive) {
      final ok = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text('${o.label} #${_d.row.number}?'),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(o.label)),
          ],
        ),
      );
      if (ok != true) return;
    }
    await _run(() => widget.api.setState(_d.row.id, o.op));
  }

  Future<void> _buildInChat() async {
    final sessions = SessionApi(dioFor(widget.creds));
    final choice = await chooseModel(context, sessions);
    if (choice == null || !mounted) return;
    Session? s;
    await _run(() async => s = await widget.api.build(_d.row.id, model: choice.id));
    final made = s;
    if (made == null || !mounted) return;
    // The new chat runs in plan mode and primes itself with the ticket (daemon side).
    await Navigator.of(context).push(sharedAxisRoute(ChatScreen(creds: widget.creds, session: made)));
    if (mounted) widget.onChanged();
  }

  Future<void> _makeTask() async {
    final r = await showMakeTaskDialog(context, title: cleanLine(_d.row.title), body: ticketTaskBody(_d));
    if (r == null) return;
    await _run(() => widget.api.makeTask(_d.row.id, title: r.title, body: r.body), done: 'Task created. Start it from the Tasks panel.');
  }

  Future<void> _sendReply() async {
    final text = _reply.text.trim();
    if (text.isEmpty) return;
    await _run(() async {
      await widget.api.reply(_d.row.id, text);
      _reply.clear();
    });
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final state = _d.row.state;
    final ops = ticketOwnerOps(state);
    final canReply = _d.discordMapped && _d.row.hasChannel;
    final note = _d.builtNote ?? '';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (_d.built && ticketIsOpen(state)) ...[
          const SizedBox(height: Spacing.sm),
          Card(
            color: theme.colorScheme.secondaryContainer,
            child: Padding(
              padding: const EdgeInsets.all(Spacing.md),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                const Chip(avatar: Icon(Icons.build_circle_outlined, size: 16), label: Text('Built — awaiting your review')),
                // Agent-written evidence: plain text only, so nothing in it can link or run.
                if (note.isNotEmpty) Padding(padding: const EdgeInsets.only(top: Spacing.sm), child: Text(note)),
                const SizedBox(height: Spacing.sm),
                Wrap(spacing: Spacing.sm, runSpacing: Spacing.xs, children: [
                  FilledButton(onPressed: _busy ? null : () => _run(() => widget.api.setState(_d.row.id, ticketCloseBuiltOp(state))), child: const Text('Close')),
                  OutlinedButton(onPressed: _busy ? null : () => _run(() => widget.reviewApi.clearBuilt(_d.row.id)), child: const Text('Not done')),
                ]),
              ]),
            ),
          ),
        ],
        if (_d.taskMerged && state == 'in_progress')
          Card(
            color: theme.colorScheme.secondaryContainer,
            child: Padding(
              padding: const EdgeInsets.all(Spacing.md),
              child: Row(children: [
                const Expanded(child: Text('Task merged. Mark ready for review?')),
                FilledButton(onPressed: _busy ? null : () => _run(() => widget.api.setState(_d.row.id, 'ready_for_review')), child: const Text('Mark ready for review')),
              ]),
            ),
          ),
        if (ops.isNotEmpty || ticketCanBuild(state)) ...[
          const SizedBox(height: Spacing.sm),
          Wrap(spacing: Spacing.sm, runSpacing: Spacing.xs, children: [
            if (ticketCanBuild(state)) ...[
              FilledButton.tonalIcon(icon: const Icon(Icons.play_arrow_outlined, size: 18), label: const Text('Build in chat'), onPressed: _busy ? null : _buildInChat),
              if (_d.taskId == null) // one Task per ticket (the daemon answers 409 task_exists otherwise)
                OutlinedButton.icon(icon: const Icon(Icons.account_tree_outlined, size: 18), label: const Text('Make Task'), onPressed: _busy ? null : _makeTask),
            ],
            for (final o in ops)
              o.destructive
                  ? OutlinedButton(onPressed: _busy ? null : () => _op(o), child: Text(o.label))
                  : FilledButton.tonal(onPressed: _busy ? null : () => _op(o), child: Text(o.label)),
          ]),
        ],
        const SizedBox(height: Spacing.lg),
        Text('Reply in Discord', style: theme.textTheme.labelLarge),
        const SizedBox(height: Spacing.xs),
        if (!canReply)
          Text(_d.discordMapped ? 'This ticket has no Discord channel yet.' : 'This project has no Discord server.', style: theme.textTheme.bodySmall)
        else
          Row(children: [
            Expanded(
              child: TextField(
                controller: _reply,
                minLines: 1,
                maxLines: 4,
                maxLength: 8000,
                decoration: const InputDecoration(hintText: 'Write a reply…', counterText: '', isDense: true, border: OutlineInputBorder()),
              ),
            ),
            IconButton(tooltip: 'Send reply', icon: const Icon(Icons.send), onPressed: _busy ? null : _sendReply),
          ]),
        for (final o in _d.outbox)
          Padding(
            padding: const EdgeInsets.only(top: Spacing.sm),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(
                o.state == 'error' ? 'Not sent${o.error == null ? '' : ': ${cleanLine(o.error!)}'}' : 'Pending: waiting for the Discord bot',
                style: theme.textTheme.labelMedium?.copyWith(color: o.state == 'error' ? theme.colorScheme.error : null),
              ),
              LimitedMarkdown(o.text),
            ]),
          ),
      ],
    );
  }
}

/// Make Task: the owner edits the title and the body (prefilled, framed as data) and confirms.
/// Returns null on cancel.
Future<({String title, String body})?> showMakeTaskDialog(BuildContext context, {required String title, required String body}) =>
    showDialog<({String title, String body})>(context: context, builder: (_) => _MakeTaskDialog(title: title, body: body));

// The dialogs own their controllers: the route's exit animation still builds the fields after
// showDialog returns, so disposing them in the caller would use them after dispose.
class _MakeTaskDialog extends StatefulWidget {
  const _MakeTaskDialog({required this.title, required this.body});
  final String title;
  final String body;

  @override
  State<_MakeTaskDialog> createState() => _MakeTaskDialogState();
}

class _MakeTaskDialogState extends State<_MakeTaskDialog> {
  late final _t = TextEditingController(text: widget.title);
  late final _b = TextEditingController(text: widget.body);

  @override
  void dispose() {
    _t.dispose();
    _b.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: const Text('Make Task'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            TextField(controller: _t, decoration: const InputDecoration(labelText: 'Title'), maxLength: 200),
            TextField(controller: _b, decoration: const InputDecoration(labelText: 'What the Task should do'), minLines: 4, maxLines: 10),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
          FilledButton(
            onPressed: () {
              if (_t.text.trim().isEmpty) return;
              Navigator.pop(context, (title: _t.text.trim(), body: _b.text));
            },
            child: const Text('Create Task'),
          ),
        ],
      );
}

const ticketTypes = ['bug', 'feature', 'update'];

/// Promote a Note to a ticket: pick the type, edit the title. Null on cancel.
Future<({String type, String title})?> showPromoteDialog(BuildContext context, {required String title}) =>
    showDialog<({String type, String title})>(context: context, builder: (_) => _PromoteDialog(title: title));

class _PromoteDialog extends StatefulWidget {
  const _PromoteDialog({required this.title});
  final String title;

  @override
  State<_PromoteDialog> createState() => _PromoteDialogState();
}

class _PromoteDialogState extends State<_PromoteDialog> {
  late final _t = TextEditingController(text: widget.title);
  String _type = 'feature';

  @override
  void dispose() {
    _t.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: const Text('Promote to ticket'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            SegmentedButton<String>(
              segments: [for (final k in ticketTypes) ButtonSegment(value: k, label: Text(ticketTypeLabel(k)))],
              selected: {_type},
              onSelectionChanged: (v) => setState(() => _type = v.first),
            ),
            const SizedBox(height: Spacing.md),
            TextField(controller: _t, decoration: const InputDecoration(labelText: 'Title'), maxLength: 120),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
          FilledButton(
            onPressed: () {
              if (_t.text.trim().isEmpty) return;
              Navigator.pop(context, (type: _type, title: _t.text.trim()));
            },
            child: const Text('Promote'),
          ),
        ],
      );
}

/// New ticket from the app (Q10). It starts approved. While the title is typed, similar
/// tickets of the project show (FTS search, no model call) so a duplicate is noticed first.
class NewTicketScreen extends StatefulWidget {
  const NewTicketScreen({super.key, required this.creds, required this.projectId, this.api, this.debounce = const Duration(milliseconds: 350)});
  final Creds creds;
  final String projectId;
  final TicketApi? api;
  final Duration debounce;

  @override
  State<NewTicketScreen> createState() => _NewTicketScreenState();
}

class _NewTicketScreenState extends State<NewTicketScreen> {
  late final TicketApi _api = widget.api ?? TicketApi(dioFor(widget.creds));
  final _title = TextEditingController();
  final _summary = TextEditingController();
  final _text = TextEditingController();
  String _type = 'bug';
  List<TicketRow> _similar = const [];
  Timer? _timer;
  int _seq = 0;
  bool _saving = false;

  @override
  void dispose() {
    _timer?.cancel();
    _title.dispose();
    _summary.dispose();
    _text.dispose();
    super.dispose();
  }

  void _onTitle(String v) {
    _timer?.cancel();
    if (v.trim().isEmpty) {
      setState(() => _similar = const []);
      return;
    }
    _timer = Timer(widget.debounce, () async {
      final seq = ++_seq;
      try {
        final rows = await _api.search(v.trim(), project: widget.projectId, limit: 5);
        if (mounted && seq == _seq) setState(() => _similar = rows);
      } catch (_) {
        if (mounted && seq == _seq) setState(() => _similar = const []);
      }
    });
  }

  bool get _valid => _title.text.trim().isNotEmpty && _text.text.trim().isNotEmpty;

  Future<void> _submit() async {
    if (!_valid || _saving) return;
    setState(() => _saving = true);
    try {
      await _api.create(widget.projectId, type: _type, title: _title.text.trim(), summary: _summary.text.trim(), text: _text.text.trim());
      if (mounted) Navigator.of(context).pop(true);
    } catch (e) {
      if (mounted) {
        setState(() => _saving = false);
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(friendlyError(e))));
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(title: const Text('New ticket'), actions: [TextButton(onPressed: _valid && !_saving ? _submit : null, child: const Text('Create'))]),
      body: ListView(
        padding: const EdgeInsets.all(Spacing.lg),
        children: [
          SegmentedButton<String>(
            segments: [for (final k in ticketTypes) ButtonSegment(value: k, label: Text(ticketTypeLabel(k)))],
            selected: {_type},
            onSelectionChanged: (v) => setState(() => _type = v.first),
          ),
          const SizedBox(height: Spacing.md),
          TextField(
            controller: _title,
            maxLength: 120,
            decoration: const InputDecoration(labelText: 'Title'),
            onChanged: (v) {
              setState(() {});
              _onTitle(v);
            },
          ),
          if (_similar.isNotEmpty) ...[
            Text('Similar tickets', style: theme.textTheme.labelLarge),
            for (final t in _similar)
              ListTile(
                dense: true,
                leading: Text('#${t.number}', style: theme.textTheme.labelLarge),
                title: Text(t.title.isEmpty ? 'Untitled' : t.title, maxLines: 1, overflow: TextOverflow.ellipsis),
                subtitle: Text('${ticketTypeLabel(t.type)} · ${ticketStateLabel(t.state, stillBroken: t.stillBroken)}'),
                onTap: () => Navigator.of(context).push(sharedAxisRoute(TicketDetailScreen(creds: widget.creds, ticketId: t.id, api: widget.api))),
              ),
            const Divider(),
          ],
          TextField(controller: _summary, maxLength: 1000, decoration: const InputDecoration(labelText: 'Summary (optional)')),
          TextField(
            controller: _text,
            minLines: 4,
            maxLines: 12,
            maxLength: 8000,
            decoration: const InputDecoration(labelText: 'Details'),
            onChanged: (_) => setState(() {}),
          ),
          const SizedBox(height: Spacing.sm),
          Text('It starts approved. If the project has a Discord server, the bot makes a channel for it.', style: theme.textTheme.bodySmall),
        ],
      ),
    );
  }
}
