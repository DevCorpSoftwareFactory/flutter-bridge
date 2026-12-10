import 'package:flutter/widgets.dart';

import '../core/envelope.dart';

/// How to locate a widget: key, text, semantics label, widget type, inspector
/// id or screen offset.
class UiTarget {
  UiTarget({
    required this.by,
    required this.value,
    this.index,
    this.exact = true,
  });

  final String by;
  final String value;
  final int? index;
  final bool exact;

  static const Set<String> validBy = <String>{'key', 'text', 'semantics', 'type', 'inspectorId', 'offset'};

  factory UiTarget.fromJson(Object? json) {
    if (json is! Map<String, dynamic>) {
      throw BridgeException(BridgeErrorCode.badRequest, 'target must be an object {by, value}');
    }
    final by = json['by'];
    final value = json['value'];
    if (by is! String || !validBy.contains(by)) {
      throw BridgeException(BridgeErrorCode.badRequest, "target.by must be one of ${validBy.join(', ')}");
    }
    if (value is! String) {
      throw BridgeException(BridgeErrorCode.badRequest, 'target.value must be a string');
    }
    return UiTarget(
      by: by,
      value: value,
      index: json['index'] as int?,
      exact: json['exact'] as bool? ?? true,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
        'by': by,
        'value': value,
        if (index != null) 'index': index,
        'exact': exact,
      };

  String describe() => '$by=${index == null ? '' : '#$index '}"$value"';
}

/// A concrete match: an element and its global rect, or a bare offset.
class ResolvedTarget {
  ResolvedTarget({this.element, required this.rect, this.semanticsId, this.label});

  final Element? element;
  final Rect rect;
  final int? semanticsId;
  final String? label;

  Offset get center => rect.center;

  bool get isPseudo => element == null && semanticsId == null;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'rect': <String, dynamic>{'left': rect.left, 'top': rect.top, 'width': rect.width, 'height': rect.height},
        if (label != null) 'label': label,
      };

  /// Candidate summaries for TARGET_AMBIGUOUS errors.
  static List<Map<String, dynamic>> summarize(Iterable<ResolvedTarget> targets) {
    return [
      for (final t in targets.take(20))
        <String, dynamic>{
          'label': t.label ?? t.element?.widget.runtimeType.toString(),
          'rect': t.toJson()['rect'],
        },
    ];
  }
}
