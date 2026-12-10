import 'dart:typed_data';

import 'package:dio/dio.dart';

import '../domain/ticket.dart';

/// Ticket read routes (docs/protocols/discord-socket.md "App REST (read)"). Bearer-gated
/// like every route; the [Dio] comes from `dioFor` (4xx returned, not thrown). Ids go into
/// paths, so each is percent-encoded.
class TicketApi {
  TicketApi(this._dio);
  final Dio _dio;

  Future<List<TicketRow>> list(String projectId, {bool includeRejected = false}) async {
    final res = await _dio.get<dynamic>(
      '/projects/${Uri.encodeComponent(projectId)}/tickets',
      queryParameters: {if (includeRejected) 'include': 'rejected'},
    );
    _check(res);
    return [for (final j in (res.data as List?) ?? const []) ?TicketRow.tryParse(j)];
  }

  Future<Map<String, TicketCount>> counts() async {
    final res = await _dio.get<dynamic>('/tickets/counts');
    _check(res);
    final out = <String, TicketCount>{};
    for (final j in (res.data as List?) ?? const []) {
      if (j is Map && j['projectId'] is String) {
        out[j['projectId'] as String] = TicketCount(j['projectId'] as String, (j['open'] as num?)?.toInt() ?? 0, (j['waiting'] as num?)?.toInt() ?? 0);
      }
    }
    return out;
  }

  /// Null when the ticket does not exist.
  Future<TicketDetail?> get(int id, {int? before, int? limit}) async {
    final res = await _dio.get<dynamic>('/tickets/$id', queryParameters: {'before': ?before, 'limit': ?limit});
    if (res.statusCode == 404) return null;
    _check(res);
    return TicketDetail.tryParse(res.data);
  }

  Future<List<TicketRow>> search(String q, {String? project, int limit = 20}) async {
    final res = await _dio.get<dynamic>('/tickets/search', queryParameters: {'q': q, 'project': ?project, 'limit': limit});
    if (res.statusCode == 400) return const []; // nothing searchable in the query
    _check(res);
    return [for (final j in (res.data as List?) ?? const []) ?TicketRow.tryParse(j)];
  }

  /// The file's bytes, fetched with the bearer token. Never rendered or opened by the daemon.
  Future<Uint8List> attachment(int ticketId, String fileId) async {
    final res = await _dio.get<List<int>>(
      '/tickets/$ticketId/attachments/${Uri.encodeComponent(fileId)}',
      options: Options(responseType: ResponseType.bytes, receiveTimeout: const Duration(minutes: 2)),
    );
    _check(res);
    return Uint8List.fromList(res.data ?? const []);
  }

  void _check(Response<dynamic> res) {
    final code = res.statusCode ?? 0;
    if (code >= 400) {
      final data = res.data;
      throw Exception(data is Map && data['error'] != null ? data['error'] : 'HTTP $code');
    }
  }
}
