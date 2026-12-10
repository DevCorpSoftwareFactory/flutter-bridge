import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_dev_bridge/src/screen/screen_capture.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('captures the rendered screen as a PNG', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          backgroundColor: Colors.blue,
          body: Center(child: Container(width: 120, height: 80, color: Colors.red)),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final capture = ScreenCapture(maxScreenshotPixels: 1000000);
    final result = await tester.runAsync(() => capture.capture());
    expect(result, isNotNull);
    final bytes = base64Decode(result!['base64'] as String);
    expect(bytes.length, greaterThan(100));
    // PNG signature.
    expect(bytes.sublist(0, 8), [137, 80, 78, 71, 13, 10, 26, 10]);
    expect(result['width'], greaterThan(0));
    expect(result['height'], greaterThan(0));
  });

  testWidgets('captures a region and respects the pixel budget', (tester) async {
    await tester.pumpWidget(const MaterialApp(home: Scaffold(body: SizedBox.expand())));
    await tester.pumpAndSettle();
    final capture = ScreenCapture(maxScreenshotPixels: 1000);
    final result = await tester.runAsync(
      () => capture.capture(region: const Rect.fromLTWH(0, 0, 50, 50), maxPixelRatio: 4),
    );
    final ratio = result!['pixelRatio'] as double;
    expect((result['width'] as int) * (result['height'] as int), lessThanOrEqualTo(4000));
    expect(ratio, lessThanOrEqualTo(4));
  });
}
