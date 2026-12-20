import 'chat_message.dart';

/// A consecutive run of tool calls, collapsed to one row in the chat so a busy
/// turn doesn't bury the conversation. Tapping the row reveals each call.
class ToolRun {
  ToolRun(this.calls);
  final List<ChatMessage> calls;

  /// Stable identity across rebuilds while the run grows at its tail.
  ChatMessage get first => calls.first;

  bool get hasError => calls.any((m) => m.toolResultIsError);

  /// File-writing calls in the run.
  int get edits => calls.where(isEditTool).length;

  /// "5 tool calls · 2 edits" — the run's header line.
  String get header {
    final n = calls.length;
    final e = edits;
    return '$n tool call${n == 1 ? '' : 's'}${e == 0 ? '' : ' · $e edit${e == 1 ? '' : 's'}'}';
  }

  /// "Read ×3 · Bash ×2" — names in first-seen order.
  String get summary {
    final counts = <String, int>{};
    for (final m in calls) {
      counts.update(m.toolName ?? 'tool', (n) => n + 1, ifAbsent: () => 1);
    }
    return counts.entries.map((e) => e.value > 1 ? '${e.key} ×${e.value}' : e.key).join(' · ');
  }
}

/// Fold [messages] into display rows: each [ChatMessage] passes through, and
/// every consecutive run of tool calls becomes one [ToolRun].
List<Object> groupToolRuns(List<ChatMessage> messages) {
  final rows = <Object>[];
  for (final m in messages) {
    if (m.role != ChatRole.tool) {
      rows.add(m);
    } else if (rows.isNotEmpty && rows.last is ToolRun) {
      (rows.last as ToolRun).calls.add(m);
    } else {
      rows.add(ToolRun([m]));
    }
  }
  return rows;
}

const _editTools = {'Edit', 'MultiEdit', 'Write', 'NotebookEdit'};

bool isEditTool(ChatMessage m) => _editTools.contains(m.toolName);

/// The short "what" of a call for its header line: a file's name, a command's
/// first line, a search pattern or URL. Empty when the input has none.
String toolTarget(ChatMessage m) {
  final input = m.toolInput ?? const {};
  for (final k in const ['file_path', 'notebook_path', 'path', 'command', 'pattern', 'url', 'query', 'description']) {
    final v = input[k];
    if (v is! String || v.trim().isEmpty) continue;
    final line = v.trim().split('\n').first;
    return k.endsWith('path') ? line.split('/').last : line;
  }
  return '';
}

/// How long a live call took, "0.4s" / "12s" / "1m 05s"; null for a call still
/// running or replayed from history (no result time).
String? toolDuration(ChatMessage m) {
  final end = m.resultAt;
  if (end == null) return null;
  final d = end.difference(m.at);
  if (d.inMilliseconds < 1000) return '${(d.inMilliseconds / 1000).toStringAsFixed(1)}s';
  if (d.inSeconds < 60) return '${d.inSeconds}s';
  return '${d.inMinutes}m ${(d.inSeconds % 60).toString().padLeft(2, '0')}s';
}
