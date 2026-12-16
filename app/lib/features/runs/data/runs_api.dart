import 'package:dio/dio.dart';

import '../domain/governor.dart';
import '../domain/run.dart';

/// Orchestration runs and the resource governor (proposal 78): GET /runs[/:id],
/// GET /governor, POST /governor/budget, PUT /sessions/:id/orchestrator.
class RunsApi {
  RunsApi(this._dio);
  final Dio _dio;

  /// Newest first; every project when [projectId] is null (`project` is optional on the daemon).
  Future<List<RunSummary>> list({String? projectId}) async {
    final res = await _dio.get<dynamic>('/runs', queryParameters: {'project': ?projectId});
    _check(res);
    return [for (final e in (res.data as List? ?? const [])) if (e is Map) RunSummary.fromJson(e.cast<String, dynamic>())];
  }

  Future<RunDetail> get(String id) async {
    final res = await _dio.get<dynamic>('/runs/${Uri.encodeComponent(id)}');
    _check(res);
    return RunDetail.fromJson((res.data as Map).cast<String, dynamic>());
  }

  Future<Governor> governor() async {
    final res = await _dio.get<dynamic>('/governor');
    _check(res);
    return Governor.fromJson((res.data as Map).cast<String, dynamic>());
  }

  /// Raises the day cap, or a task's cap when [taskId] is set. [usd] must exceed the
  /// current cap: the daemon answers 400 with the reason, which is thrown as the message.
  Future<void> raiseBudget({String? taskId, required double usd}) async {
    final res = await _dio.post<dynamic>('/governor/budget', data: {
      'scope': taskId == null ? 'day' : 'task',
      'taskId': ?taskId,
      'usd': usd,
    });
    _check(res);
  }

  /// Orchestrator mode on or off (Claude sessions only); returns the daemon's answer.
  Future<bool> setOrchestrator(String sessionId, bool on) async {
    final res = await _dio.put<dynamic>('/sessions/${Uri.encodeComponent(sessionId)}/orchestrator', data: {'on': on});
    _check(res);
    final d = res.data;
    return d is Map ? d['orchestrator'] == true : on;
  }

  // dioFor doesn't throw on 4xx; surface them (a 400 names the reason).
  void _check(Response<dynamic> res) {
    final code = res.statusCode ?? 0;
    if (code >= 400) {
      final data = res.data;
      throw Exception(data is Map && data['error'] != null ? data['error'] : 'HTTP $code');
    }
  }
}
