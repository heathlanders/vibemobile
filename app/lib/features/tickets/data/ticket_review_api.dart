import 'package:dio/dio.dart';

import '../domain/ticket.dart';

/// Built-flag review routes (proposal 85; docs/protocols/discord-socket.md "App REST (owner
/// actions)"): clear one flag, and act on many tickets at once. Owner only. Separate from
/// [TicketApi] so its test fakes stay as they are. Closing one built ticket is
/// `TicketApi.setState(id, 'close_built')`.
class TicketReviewApi {
  TicketReviewApi(this._dio);
  final Dio _dio;

  /// Not done: clears the built flag and its note. The state is unchanged.
  Future<void> clearBuilt(int id) async => _check(await _dio.post<dynamic>('/tickets/$id/built/clear'));

  /// [action] is `close`, `send_review` or `not_done`; [ids] are 1–100 ticket ids in one
  /// project. One ticket failing never stops the others: each has its own result.
  Future<List<TicketBatchResult>> batch(String projectId, String action, List<int> ids) async {
    final res = await _dio.post<dynamic>(
      '/projects/${Uri.encodeComponent(projectId)}/tickets/batch',
      data: {'action': action, 'ids': ids},
    );
    _check(res);
    final data = res.data;
    final list = data is Map && data['results'] is List ? data['results'] as List : const [];
    return [for (final j in list) ?TicketBatchResult.tryParse(j)];
  }

  void _check(Response<dynamic> res) {
    final code = res.statusCode ?? 0;
    if (code >= 400) {
      final data = res.data;
      final err = data is Map && data['error'] != null ? '${data['error']}' : 'HTTP $code';
      throw Exception(err == 'not_built' ? 'This ticket is not marked built.' : err);
    }
  }
}
