# Pick one test next to Run. One of them fails: step through it to find out why.
import unittest


def median(values):
    ordered = sorted(values)
    middle = len(ordered) // 2
    return ordered[middle]


class MedianTest(unittest.TestCase):
    def setUp(self):
        self.odd = [5, 1, 3]

    def test_odd_length(self):
        self.assertEqual(median(self.odd), 3)

    def test_even_length(self):
        self.assertEqual(median([1, 2, 3, 4]), 2.5)

    def test_leaves_the_list_alone(self):
        median(self.odd)
        self.assertEqual(self.odd, [5, 1, 3])


if __name__ == "__main__":
    print("median of 5, 1, 3 is", median([5, 1, 3]))
