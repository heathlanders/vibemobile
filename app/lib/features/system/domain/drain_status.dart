/// `/drain` (proposal 82): what the daemon is still waiting for before a restart.
class DrainStatus {
  const DrainStatus({
    required this.active,
    this.deadline,
    this.ready = false,
    this.forced = false,
    this.sessions = const [],
    this.work = const [],
  });

  final bool active;
  final DateTime? deadline;
  final bool ready;

  /// Ready only because the deadline passed: never show this as safe.
  final bool forced;
  final List<DrainSession> sessions;
  final List<DrainWork> work;

  factory DrainStatus.fromJson(Map<String, dynamic> j) {
    List<T> list<T>(String k, T Function(Map<String, dynamic>) f) =>
        ((j[k] as List?) ?? const []).map((e) => f((e as Map).cast<String, dynamic>())).toList();
    return DrainStatus(
      active: j['active'] == true,
      deadline: DateTime.tryParse((j['deadline'] as String?) ?? ''),
      ready: j['ready'] == true,
      forced: j['forced'] == true,
      sessions: list('sessions', DrainSession.fromJson),
      work: list('work', DrainWork.fromJson),
    );
  }
}

class DrainSession {
  const DrainSession({required this.id, required this.title, required this.kind, required this.state});
  final String id;
  final String title;
  final String kind;

  /// `busy`, `waiting_owner`, `safe`, `timed_out` or `terminal`.
  final String state;

  bool get waitingOwner => state == 'waiting_owner';

  /// A chat that a restart would cut off. Terminals never block a drain.
  bool get running => state != 'safe' && state != 'terminal';

  String get stateLabel => switch (state) {
        'busy' => 'Working',
        'waiting_owner' => 'Waiting for you',
        'safe' => 'Safe',
        'timed_out' => 'Ran out of time',
        'terminal' => 'Terminal',
        _ => state,
      };

  factory DrainSession.fromJson(Map<String, dynamic> j) {
    final kind = (j['kind'] as String?) ?? 'claude';
    return DrainSession(
      id: j['id'] as String,
      title: (j['title'] as String?) ?? (kind == 'claude' ? 'Untitled chat' : 'Untitled terminal'),
      kind: kind,
      state: (j['state'] as String?) ?? 'busy',
    );
  }
}

/// Work with no live session: a step being verified or an item being merged.
class DrainWork {
  const DrainWork({required this.kind, required this.title});
  final String kind; // `verify` | `merge`
  final String title;

  String get stateLabel => kind == 'verify' ? 'Being verified' : 'Being merged';

  factory DrainWork.fromJson(Map<String, dynamic> j) =>
      DrainWork(kind: (j['kind'] as String?) ?? '', title: (j['title'] as String?) ?? 'Untitled task');
}
