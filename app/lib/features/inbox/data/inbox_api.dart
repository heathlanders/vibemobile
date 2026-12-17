import 'package:dio/dio.dart';

import '../domain/inbox_item.dart';

/// REST client for `/inbox` (docs/protocols/inbox.md). The [Dio] comes from `dioFor`,
/// so 4xx arrives as a response and 5xx / network errors throw.
class InboxApi {
  InboxApi(this._dio);
  final Dio _dio;

  /// Open rows (not done, not snoozed), newest first.
  Future<List<InboxItem>> listOpen({int limit = 200}) => _list('open', limit);

  /// Rows hidden by a snooze that has not run out yet (the Inbox shows only their count).
  Future<List<InboxItem>> listSnoozed({int limit = 200}) => _list('snoozed', limit);

  Future<List<InboxItem>> _list(String state, int limit) async {
    final res = await _dio.get<List<dynamic>>('/inbox', queryParameters: {'state': state, 'limit': limit});
    if (res.statusCode != 200) throw Exception('inbox list failed (${res.statusCode})');
    return (res.data ?? []).map(InboxItem.tryParse).whereType<InboxItem>().toList();
  }

  /// One row; null when it is gone (404: purged).
  Future<InboxItem?> get(String id) async {
    final res = await _dio.get<Map<String, dynamic>>('/inbox/${Uri.encodeComponent(id)}');
    if (res.statusCode == 404) return null;
    if (res.statusCode != 200) throw Exception('inbox get failed (${res.statusCode})');
    return InboxItem.tryParse(res.data);
  }

  /// Each action returns false when the row is gone (404: purged), true on success.
  Future<bool> read(String id) => _post('/inbox/${Uri.encodeComponent(id)}/read');
  Future<bool> done(String id) => _post('/inbox/${Uri.encodeComponent(id)}/done');
  Future<bool> snooze(String id, DateTime until) =>
      _post('/inbox/${Uri.encodeComponent(id)}/snooze', {'until': until.toUtc().toIso8601String()});

  Future<bool> _post(String path, [Map<String, dynamic>? body]) async {
    final res = await _dio.post<void>(path, data: body);
    if (res.statusCode == 404) return false;
    if (res.statusCode == null || res.statusCode! >= 300) throw Exception('inbox action failed (${res.statusCode})');
    return true;
  }
}
