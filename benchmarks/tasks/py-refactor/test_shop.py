import unittest
from pricing import order_total
from shop import checkout


class T(unittest.TestCase):
    def test_total(self):
        self.assertEqual(order_total([{"price": 2, "qty": 3}]), 6)

    def test_checkout(self):
        self.assertEqual(checkout([{"price": 1, "qty": 1}])["total"], 1)


if __name__ == "__main__":
    unittest.main()
