import 'package:flutter/foundation.dart';

class CartItem {
  CartItem(this.name, this.price);
  final String name;
  final double price;

  Map<String, dynamic> toJson() => {'name': name, 'price': price};
}

class CartModel extends ChangeNotifier {
  final List<CartItem> _items = [];

  List<CartItem> get items => List.unmodifiable(_items);

  double get total => _items.fold(0, (sum, item) => sum + item.price);

  void add(String name) {
    _items.add(CartItem(name, 99.9));
    notifyListeners();
  }

  void clear() {
    _items.clear();
    notifyListeners();
  }
}
