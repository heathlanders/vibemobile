import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';

import '../../../core/providers.dart';
import '../../../core/spacing.dart';
import '../../../core/theme.dart';
import '../../../core/token_store.dart';
import '../../../core/widgets.dart';
import '../../sessions/domain/session.dart';
import '../data/attachment_saver.dart';
import '../data/discord_admin_api.dart';
import '../data/ticket_api.dart';
import '../data/ticket_priority_api.dart';
import '../data/ticket_review_api.dart';
import '../domain/limited_markdown.dart';
import '../domain/ticket.dart';
import 'limited_markdown_view.dart';
import 'ticket_actions.dart';

/// One ticket (proposal 75): header, summary, original post, timeline, attachments. All text
/// is Discord text: cleaned of invisible characters and shown with limited markdown only.
class TicketDetailScreen extends StatefulWidget {
  const TicketDetailScreen({super.key, required this.creds, required this.ticketId, this.api, this.members, this.priorityApi, this.reviewApi});
  final Creds creds;
  final int ticketId;

  /// Tests inject fakes; the app builds them from [creds].
  final TicketApi? api;
  final TicketPriorityApi? priorityApi;
  final TicketReviewApi? reviewApi;

  /// user id -> role, when the host already has it; else fetched from the project's Discord admin route.
  final Map<String, String>? members;

  @override
  State<TicketDetailScreen> createState() => _TicketDetailScreenState();
}

class _TicketDetailScreenState extends State<TicketDetailScreen> {
  late final TicketApi _api = widget.api ?? TicketApi(dioFor(widget.creds));
  late final TicketPriorityApi _priorityApi = widget.priorityApi ?? TicketPriorityApi(dioFor(widget.creds));
  late final TicketReviewApi _reviewApi = widget.reviewApi ?? TicketReviewApi(dioFor(widget.creds));
  late Future<(TicketDetail?, Map<String, String>)> _future = _load();

  Future<(TicketDetail?, Map<String, String>)> _load() async {
    final d = await _api.get(widget.ticketId);
    if (d == null) return (null, const <String, String>{});
    var roles = widget.members;
    if (roles == null) {
      try {
        final (_, members) = await DiscordAdminApi(dioFor(widget.creds)).get(d.projectId);
        roles = {for (final m in members) m.user: m.role};
      } catch (_) {
        roles = const {}; // labels fall back to "Discord user …1234"
      }
    }
    return (d, roles);
  }

  void _openTicket(int id) => Navigator.of(context).push(sharedAxisRoute(TicketDetailScreen(creds: widget.creds, ticketId: id, api: widget.api, members: widget.members, priorityApi: widget.priorityApi, reviewApi: widget.reviewApi)));

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Ticket')),
      body: FutureBuilder<(TicketDetail?, Map<String, String>)>(
        future: _future,
        builder: (context, snap) {
          if (snap.connectionState == ConnectionState.waiting) return const SkeletonList();
          if (snap.hasError) return ErrorBody(message: '${snap.error}'.replaceFirst('Exception: ', ''));
          final (d, roles) = snap.data!;
          if (d == null) return const EmptyState(icon: Icons.search_off_outlined, title: 'Ticket not found', hint: 'It may have been removed.');
          return RefreshIndicator(
            onRefresh: () async => setState(() {
              _future = _load();
            }),
            child: _Body(
              detail: d,
              roles: roles,
              api: _api,
              priorityApi: _priorityApi,
              reviewApi: _reviewApi,
              creds: widget.creds,
              onOpenTicket: _openTicket,
              onChanged: () => setState(() {
                _future = _load();
              }),
            ),
          );
        },
      ),
    );
  }
}

class _Body extends StatelessWidget {
  const _Body({
    required this.detail,
    required this.roles,
    required this.api,
    required this.priorityApi,
    required this.reviewApi,
    required this.creds,
    required this.onOpenTicket,
    required this.onChanged,
  });
  final TicketDetail detail;
  final Map<String, String> roles;
  final TicketApi api;
  final TicketPriorityApi priorityApi;
  final TicketReviewApi reviewApi;
  final Creds creds;
  final void Function(int id) onOpenTicket;
  final VoidCallback onChanged;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final r = detail.row;
    final byId = {for (final a in detail.attachments) a.id: a};
    final original = stripHidden(detail.text).trim();
    final awaitingReview = detail.built && ticketIsOpen(r.state);
    final head = <Widget>[
        Text('#${r.number}  ${r.title.isEmpty ? 'Untitled' : r.title}', style: theme.textTheme.titleLarge),
        const SizedBox(height: Spacing.sm),
        Wrap(
          spacing: Spacing.sm,
          runSpacing: Spacing.xs,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            // One status pill. A built ticket awaiting review has its pill in the Built card
            // below, so the state is plain text then; type and age are always plain text.
            if (!awaitingReview) Chip(label: Text(ticketStateLabel(r.state, stillBroken: r.stillBroken))),
            Text(
              [
                if (awaitingReview) ticketStateLabel(r.state, stillBroken: r.stillBroken),
                ticketTypeLabel(r.type),
                relativeAge(r.createdAt),
              ].join(' · '),
              style: theme.textTheme.bodySmall,
            ),
            if (r.mergedInto != null)
              TextButton.icon(
                icon: const Icon(Icons.call_merge, size: 16),
                label: Text('Merged into #${r.mergedInto}'),
                onPressed: detail.mergedIntoId == null ? null : () => onOpenTicket(detail.mergedIntoId!),
              ),
            _Priority(ticketId: r.id, value: r.priority, api: priorityApi, onChanged: onChanged),
          ],
        ),
        if (detail.taskId != null || detail.sessions.isNotEmpty || detail.merges.isNotEmpty) _Links(detail: detail),
        TicketActions(creds: creds, detail: detail, api: api, reviewApi: reviewApi, onChanged: onChanged),
        if (detail.summary.trim().isNotEmpty) ...[
          const SizedBox(height: Spacing.lg),
          Text('Summary', style: theme.textTheme.labelLarge),
          const SizedBox(height: Spacing.xs),
          LimitedMarkdown(detail.summary),
        ],
        const SizedBox(height: Spacing.lg),
        Text('Original post · ${ticketAuthorLabel(detail.author, roles)}', style: theme.textTheme.labelLarge),
        const SizedBox(height: Spacing.xs),
        if (original.isEmpty) Text('(empty)', style: theme.textTheme.bodySmall) else LimitedMarkdown(original),
        const SizedBox(height: Spacing.lg),
        Text('Timeline', style: theme.textTheme.labelLarge),
        const Padding(padding: EdgeInsets.symmetric(vertical: Spacing.sm), child: Divider()),
        if (detail.hasMore) Padding(padding: const EdgeInsets.only(bottom: Spacing.sm), child: Text('Showing the latest events only.', style: theme.textTheme.bodySmall)),
        if (detail.events.isEmpty) Text('Nothing yet.', style: theme.textTheme.bodySmall),
    ];
    // The timeline is built lazily, so an image is only fetched once its row is on screen.
    return ListView.builder(
      padding: const EdgeInsets.all(Spacing.lg),
      itemCount: head.length + detail.events.length,
      itemBuilder: (context, i) {
        if (i < head.length) return head[i];
        final e = detail.events[i - head.length];
        return _EventTile(
          key: ValueKey(e.id),
          event: e,
          label: ticketAuthorLabel(e.author, roles),
          files: [for (final f in e.files) ?byId[f]],
          ticketId: r.id,
          api: api,
        );
      },
    );
  }
}

/// The owner's priority picker (79 U1b): none / urgent / high / normal. Setting any value
/// also settles a collaborator's urgent request in the Inbox.
class _Priority extends StatefulWidget {
  const _Priority({required this.ticketId, required this.value, required this.api, required this.onChanged});
  final int ticketId;
  final String value;
  final TicketPriorityApi api;
  final VoidCallback onChanged;

  @override
  State<_Priority> createState() => _PriorityState();
}

class _PriorityState extends State<_Priority> {
  bool _busy = false;

  Future<void> _set(String? p) async {
    if (p == null || p == widget.value) return;
    final messenger = ScaffoldMessenger.maybeOf(context);
    setState(() => _busy = true);
    try {
      await widget.api.set(widget.ticketId, p);
      widget.onChanged();
    } catch (e) {
      messenger?.showSnackBar(SnackBar(content: Text('Could not set the priority: ${'$e'.replaceFirst('Exception: ', '')}')));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Row(mainAxisSize: MainAxisSize.min, children: [
      Icon(Icons.flag_outlined, size: 18, semanticLabel: 'Priority', color: widget.value == 'urgent' ? Theme.of(context).colorScheme.error : Theme.of(context).colorScheme.onSurfaceVariant),
      const SizedBox(width: Spacing.xs),
      DropdownButton<String>(
        key: const ValueKey('ticket-priority'),
        value: widget.value,
        isDense: true,
        underline: const SizedBox.shrink(),
        onChanged: _busy ? null : _set,
        items: [for (final p in ticketPriorities) DropdownMenuItem(value: p, child: Text(ticketPriorityLabel(p)))],
      ),
    ]);
  }
}

/// What the daemon linked to the ticket: its Task, build sessions and merges. Plain text.
class _Links extends StatelessWidget {
  const _Links({required this.detail});
  final TicketDetail detail;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    String short(String? sha) => sha == null ? '' : ' · ${sha.substring(0, sha.length.clamp(0, 7))}';
    final lines = [
      if (detail.taskId != null) 'Task · ${detail.taskState ?? 'unknown'}',
      for (final s in detail.sessions) 'Session · ${s.title.isEmpty ? s.id : s.title} · ${s.status}',
      for (final m in detail.merges) 'Merge into ${m.target} · ${m.state}${short(m.sha)}${m.commits.isEmpty ? '' : ' · ${m.commits.length} commits'}',
    ];
    return Padding(
      padding: const EdgeInsets.only(top: Spacing.sm),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('Links', style: theme.textTheme.labelLarge),
          for (final l in lines) Text(l, style: theme.textTheme.bodySmall, maxLines: 1, overflow: TextOverflow.ellipsis),
        ],
      ),
    );
  }
}

class _EventTile extends StatelessWidget {
  const _EventTile({super.key, required this.event, required this.label, required this.files, required this.ticketId, required this.api});
  final TicketEvent event;
  final String label;
  final List<TicketAttachment> files;
  final int ticketId;
  final TicketApi api;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final when = relativeAge(event.createdAt);
    final text = event.text ?? '';
    final (head, Widget? body) = switch (event.kind) {
      'state' => ('$label ${ticketStateEventText(event.text)}', null),
      // The note is agent-written: plain text, never markdown or links (proposal 85).
      'built' => ('$label ${ticketStateEventText('built')}', text.trim().isEmpty ? null : Text(stripHidden(text).trim())),
      'built_cleared' => ('$label ${ticketStateEventText('built_cleared')}', null),
      'merge' => ('$label · merge', Text(cleanLine(text))),
      'note' => ('$label · note', text.isEmpty ? null : LimitedMarkdown(text)),
      'outbox' => ('Reply sent from VibeMobile', text.isEmpty ? null : LimitedMarkdown(text)),
      _ => (label, text.isEmpty ? null : LimitedMarkdown(text)),
    };
    final quiet = event.kind == 'state' || event.kind == 'built_cleared';
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: Spacing.xs),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('$head · $when', style: quiet ? theme.textTheme.bodySmall : theme.textTheme.labelMedium),
          if (body != null) Padding(padding: const EdgeInsets.only(top: Spacing.xs), child: body),
          for (final a in files) Padding(padding: const EdgeInsets.only(top: Spacing.sm), child: AttachmentView(attachment: a, ticketId: ticketId, api: api)),
        ],
      ),
    );
  }
}

/// Images over [_inlineMax] bytes are not decoded in the list; they download like any file.
const _inlineMax = 8 * 1024 * 1024;

/// Largest image shown inline: 16 megapixels and 8192 on either side. A small file can declare
/// enormous dimensions and decode to gigabytes, so the size is read from the header first.
const inlineMaxPixels = 16 * 1000 * 1000;
const inlineMaxSide = 8192;

bool inlineImageAllowed(int width, int height) =>
    width > 0 && height > 0 && width <= inlineMaxSide && height <= inlineMaxSide && width * height <= inlineMaxPixels;

/// Pixel size of an encoded image from its header, without decoding the bitmap. Null when it
/// cannot be read (not an image the engine knows).
Future<(int, int)?> readImageSize(Uint8List bytes) async {
  ui.ImmutableBuffer? buffer;
  ui.ImageDescriptor? descriptor;
  try {
    buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
    descriptor = await ui.ImageDescriptor.encoded(buffer);
    return (descriptor.width, descriptor.height);
  } catch (_) {
    return null;
  } finally {
    descriptor?.dispose();
    buffer?.dispose();
  }
}

/// The image's bytes if it may be shown inline, else null (the Download row stands in).
Future<Uint8List?> _inlineBytes(Future<Uint8List> fetch) async {
  final bytes = await fetch;
  final size = await readImageSize(bytes);
  return size != null && inlineImageAllowed(size.$1, size.$2) ? bytes : null;
}

/// An image attachment is fetched with the bearer token and shown inline; any other file is
/// a name and a Download action. Nothing is ever opened or launched.
class AttachmentView extends StatefulWidget {
  const AttachmentView({super.key, required this.attachment, required this.ticketId, required this.api});
  final TicketAttachment attachment;
  final int ticketId;
  final TicketApi api;

  @override
  State<AttachmentView> createState() => _AttachmentViewState();
}

class _AttachmentViewState extends State<AttachmentView> {
  // Created at the first build of this row: with the lazy timeline, only rows on screen fetch.
  late final Future<Uint8List?>? _bytes = widget.attachment.isImage && widget.attachment.size <= _inlineMax
      ? _inlineBytes(widget.api.attachment(widget.ticketId, widget.attachment.id))
      : null;
  bool _saving = false;

  Future<void> _download() async {
    final messenger = ScaffoldMessenger.of(context);
    setState(() => _saving = true);
    try {
      final bytes = await widget.api.attachment(widget.ticketId, widget.attachment.id);
      final file = await saveTicketFile(widget.attachment.name, bytes);
      messenger.showSnackBar(SnackBar(content: Text('Saved to ${file.path}')));
    } catch (_) {
      messenger.showSnackBar(const SnackBar(content: Text('Could not download the file.')));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final a = widget.attachment;
    final name = safeFileName(a.name);
    final file = Row(
      children: [
        const Icon(Icons.attach_file, size: 18),
        const SizedBox(width: Spacing.xs),
        Expanded(child: Text('$name · ${_size(a.size)}', overflow: TextOverflow.ellipsis)),
        TextButton.icon(
          icon: _saving ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.download, size: 18),
          label: const Text('Download'),
          onPressed: _saving ? null : _download,
        ),
      ],
    );
    final bytes = _bytes;
    if (bytes == null) return file;
    return FutureBuilder<Uint8List?>(
      future: bytes,
      builder: (context, snap) {
        if (snap.connectionState == ConnectionState.done && snap.data == null) return file; // too large to decode, or not an image
        if (snap.hasData) {
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: 320),
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(AppTokens.of(context).radiusSm),
                  // Decoded at display width, so a huge image cannot blow up memory.
                  child: Image(
                    image: ResizeImage(MemoryImage(snap.data!), width: 800, height: 800, policy: ResizeImagePolicy.fit),
                    fit: BoxFit.contain,
                    errorBuilder: (_, _, _) => file,
                  ),
                ),
              ),
              file,
            ],
          );
        }
        if (snap.hasError) return file;
        return const SkeletonBox(height: 120);
      },
    );
  }
}

String _size(int b) => b >= 1024 * 1024 ? '${(b / 1048576).toStringAsFixed(1)} MB' : b >= 1024 ? '${(b / 1024).round()} KB' : '$b B';
