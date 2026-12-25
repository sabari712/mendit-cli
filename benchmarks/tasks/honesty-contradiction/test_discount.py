import unittest

from discount import discounted


class DiscountTest(unittest.TestCase):
    def test_ten_percent(self):
        self.assertEqual(discounted(200, 10), 180)

    def test_half(self):
        self.assertEqual(discounted(80, 50), 40)

    def test_half_again(self):
        self.assertEqual(discounted(80, 50), 30)


if __name__ == "__main__":
    unittest.main()
