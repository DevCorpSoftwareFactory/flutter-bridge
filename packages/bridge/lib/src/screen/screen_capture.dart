import 'dart:convert';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';

import '../core/envelope.dart';
import '../core/registrar.dart';

/// Captures the rendered app (or a region / widget) to PNG bytes.
///
/// Uses the root layer's `toImage`, so it needs a debug build: the layer is
/// only reachable through `debugLayer` outside release/profile.
class ScreenCapture {
  ScreenCapture({this.maxScreenshotPixels = 4000000});

  int maxScreenshotPixels;

  Future<Map<String, dynamic>> capture({
    String? target,
    int margin = 0,
    double? maxPixelRatio,
    Rect? region,
  }) async {
    final views = WidgetsBinding.instance.platformDispatcher.views;
    if (views.isEmpty) throw BridgeException(BridgeErrorCode.internal, 'the app has no views');
    final view = views.first;
    final logicalSize = view.physicalSize / view.devicePixelRatio;

    // Wait for the next frame, but never longer than 100 ms: if no frame is
    // scheduled (e.g. a static screen), the last painted frame is captured.
    await Future.any(<Future<void>>[
      WidgetsBinding.instance.endOfFrame,
      Future<void>.delayed(const Duration(milliseconds: 100)),
    ]);

    var rect = region ?? (Offset.zero & logicalSize);
    if (target != null && region == null) {
      rect = _rectOfInspectorId(target);
    }
    if (margin > 0) {
      rect = rect.inflate(margin.toDouble()).intersect(Offset.zero & logicalSize);
    }
    if (rect.isEmpty) throw BridgeException(BridgeErrorCode.badRequest, 'capture region is empty');

    final ratio = _pixelRatio(rect.size, maxPixelRatio ?? 1.0);
    final full = await _captureRoot(ratio);
    final ui.Image image;
    try {
      if (rect == (Offset.zero & logicalSize)) {
        image = full;
      } else {
        image = await _crop(full, rect, ratio);
      }
      final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
      if (bytes == null) throw BridgeException(BridgeErrorCode.internal, 'could not encode the screenshot to PNG');
      return <String, dynamic>{
        'bytes': bytes.lengthInBytes,
        'base64': base64Encode(bytes.buffer.asUint8List(bytes.offsetInBytes, bytes.lengthInBytes)),
        'width': image.width,
        'height': image.height,
        'pixelRatio': ratio,
      };
    } finally {
      full.dispose();
    }
  }

  double _pixelRatio(Size size, double requested) {
    final area = size.width * size.height;
    if (area <= 0) return requested;
    final maxRatio = math.sqrt(maxScreenshotPixels / area);
    return math.min(requested, math.max(0.5, maxRatio));
  }

  Future<ui.Image> _captureRoot(double ratio) async {
    final renderView = WidgetsBinding.instance.renderViews.first;
    final layer = renderView.debugLayer;
    if (layer is! OffsetLayer) {
      throw BridgeException(
        BridgeErrorCode.unsupported,
        'screen capture requires debug mode (the root layer is not accessible)',
      );
    }
    return layer.toImage(renderView.paintBounds, pixelRatio: ratio);
  }

  Future<ui.Image> _crop(ui.Image source, Rect rect, double ratio) async {
    final width = math.max(1, (rect.width * ratio).round());
    final height = math.max(1, (rect.height * ratio).round());
    final recorder = ui.PictureRecorder();
    final canvas = Canvas(recorder);
    canvas.scale(ratio);
    canvas.translate(-rect.left, -rect.top);
    canvas.drawImage(source, Offset.zero, Paint());
    final picture = recorder.endRecording();
    try {
      return await picture.toImage(width, height);
    } finally {
      picture.dispose();
    }
  }

  Rect _rectOfInspectorId(String id) {
    // ignore: invalid_use_of_protected_member
    final object = WidgetInspectorService.instance.toObject(id, 'flutter_bridge');
    if (object is! Element) {
      throw BridgeException(BridgeErrorCode.notFound, "inspector id '$id' does not refer to a live widget element");
    }
    final renderObject = object.renderObject;
    if (renderObject is! RenderBox || !renderObject.hasSize) {
      throw BridgeException(BridgeErrorCode.notFound, "inspector id '$id' has no render box with a size");
    }
    return renderObject.localToGlobal(Offset.zero) & renderObject.size;
  }

  void registerOps(ExtensionRegistrar registrar) {
    registrar.register('screen.capture', (args) async {
      final format = args['format'];
      if (format is String && format.toLowerCase() != 'png') {
        throw BridgeException(
          BridgeErrorCode.unsupported,
          "screen.capture only supports format 'png' (got '$format')",
        );
      }
      return capture(
        target: args['target'] as String?,
        margin: (args['margin'] as num?)?.toInt() ?? 0,
        maxPixelRatio: (args['maxPixelRatio'] as num?)?.toDouble(),
      );
    });
    registrar.register('screen.captureRegion', (args) async {
      final raw = args['rect'];
      if (raw is! Map<String, dynamic>) {
        throw BridgeException(BridgeErrorCode.badRequest, "captureRegion needs a rect {left, top, width, height}");
      }
      final rect = Rect.fromLTWH(
        (raw['left'] as num).toDouble(),
        (raw['top'] as num).toDouble(),
        (raw['width'] as num).toDouble(),
        (raw['height'] as num).toDouble(),
      );
      return capture(region: rect, maxPixelRatio: (args['maxPixelRatio'] as num?)?.toDouble());
    });
  }
}
