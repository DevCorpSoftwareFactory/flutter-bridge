import 'dart:math' as math;

import 'package:flutter/scheduler.dart';

import '../core/event_bus.dart';
import '../core/registrar.dart';

/// Frame timing statistics collected with [SchedulerBinding.addTimingsCallback].
///
/// A frame is considered janky when its build or raster phase exceeds the
/// 16 ms budget of a 60 Hz display (a 120 Hz device would use 8 ms; the budget
/// is derived from the display refresh rate when available).
class FrameStats {
  FrameStats({required this.events, this.maxSamples = 600});

  final EventBus events;
  final int maxSamples;

  final List<FrameTiming> _samples = <FrameTiming>[];
  bool _watching = false;
  bool _installed = false;
  double _budgetMs = 16.0;

  void install() {
    if (_installed) return;
    _installed = true;
    final refreshRate = SchedulerBinding.instance.platformDispatcher.views.first.display.refreshRate;
    if (refreshRate > 0) _budgetMs = 1000.0 / refreshRate;
    SchedulerBinding.instance.addTimingsCallback(_onTimings);
  }

  void _onTimings(List<FrameTiming> timings) {
    for (final timing in timings) {
      _samples.add(timing);
      if (_samples.length > maxSamples) _samples.removeAt(0);
      if (_watching) {
        events.emit('frame', <String, dynamic>{
          'buildMs': timing.buildDuration.inMicroseconds / 1000.0,
          'rasterMs': timing.rasterDuration.inMicroseconds / 1000.0,
          'totalMs': timing.totalSpan.inMicroseconds / 1000.0,
          'vsyncOverheadMs': timing.vsyncOverhead.inMicroseconds / 1000.0,
        });
      }
    }
  }

  Map<String, dynamic> stats({bool reset = false}) {
    final totals = _samples.map((t) => t.totalSpan.inMicroseconds / 1000.0).toList()..sort();
    final builds = _samples.map((t) => t.buildDuration.inMicroseconds / 1000.0).toList()..sort();
    final rasters = _samples.map((t) => t.rasterDuration.inMicroseconds / 1000.0).toList()..sort();
    double percentile(List<double> values, double p) {
      if (values.isEmpty) return 0;
      final index = ((values.length - 1) * p).round();
      return values[index];
    }

    final janky = _samples
        .where((t) =>
            t.buildDuration.inMicroseconds / 1000.0 > _budgetMs ||
            t.rasterDuration.inMicroseconds / 1000.0 > _budgetMs)
        .length;
    final result = <String, dynamic>{
      'count': _samples.length,
      'janky': janky,
      'budgetMs': _budgetMs,
      'worstMs': totals.isEmpty ? 0 : totals.last,
      'p50Ms': percentile(totals, 0.50),
      'p95Ms': percentile(totals, 0.95),
      'p99Ms': percentile(totals, 0.99),
      'buildP95Ms': percentile(builds, 0.95),
      'rasterP95Ms': percentile(rasters, 0.95),
      'last': _samples
          .skip(math.max(0, _samples.length - 30))
          .map((t) => <String, dynamic>{
                'buildMs': t.buildDuration.inMicroseconds / 1000.0,
                'rasterMs': t.rasterDuration.inMicroseconds / 1000.0,
              })
          .toList(),
    };
    if (reset) _samples.clear();
    return result;
  }

  bool setWatching(bool watching) {
    _watching = watching;
    events.setWatching('frame', watching);
    return watching;
  }

  void registerOps(ExtensionRegistrar registrar) {
    registrar.register('frames.stats', (args) async => stats(reset: args['reset'] == true));
    registrar.register('frames.watch', (args) async => <String, dynamic>{'watching': setWatching(true)});
    registrar.register('frames.unwatch', (args) async => <String, dynamic>{'watching': setWatching(false)});
  }
}
