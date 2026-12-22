import 'package:dio/dio.dart';

import '../domain/drain_status.dart';

/// `/drain` (proposal 82). Every call returns null on a daemon that has no drain (404).
class DrainApi {
  DrainApi(this._dio);
  final Dio _dio;

  Future<DrainStatus?> status() => _read(_dio.get<dynamic>('/drain'));

  /// Start draining with the daemon's default timeout.
  Future<DrainStatus?> start() => _read(_dio.post<dynamic>('/drain'));

  Future<DrainStatus?> cancel() => _read(_dio.delete<dynamic>('/drain'));

  Future<DrainStatus?> _read(Future<Response<dynamic>> request) async {
    final res = await request;
    if (res.statusCode == 404) return null;
    final data = res.data;
    if (res.statusCode != 200 || data is! Map) {
      throw Exception((data is Map ? data['error'] as String? : null) ?? 'could not reach restart status (${res.statusCode})');
    }
    return DrainStatus.fromJson(data.cast<String, dynamic>());
  }
}
