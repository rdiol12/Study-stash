"""Regression tests for pyplayready key-field serialization."""
import unittest

from native.playready_license import key_field_hex


class PlayReadyKeyFieldHexTests(unittest.TestCase):
    def test_bytes_are_encoded_as_hex(self):
        self.assertEqual(key_field_hex(bytes.fromhex("00112233445566778899aabbccddeeff"), "key"), "00112233445566778899aabbccddeeff")

    def test_hex_string_is_normalized(self):
        self.assertEqual(key_field_hex("AABBCCDDEEFF00112233445566778899", "key"), "aabbccddeeff00112233445566778899")

    def test_hyphenated_uuid_string_is_normalized(self):
        self.assertEqual(key_field_hex("00112233-4455-6677-8899-aabbccddeeff", "key ID"), "00112233445566778899aabbccddeeff")

    def test_hex_property_string_is_supported(self):
        class HexValue:
            hex = "00112233445566778899AABBCCDDEEFF"
        self.assertEqual(key_field_hex(HexValue(), "key"), "00112233445566778899aabbccddeeff")

    def test_invalid_hex_is_rejected(self):
        with self.assertRaises(ValueError):
            key_field_hex("not-a-key", "content key")

    def test_wrong_length_is_rejected(self):
        with self.assertRaises(ValueError):
            key_field_hex("0011", "key ID")

    def test_unsupported_type_is_rejected(self):
        with self.assertRaises(TypeError):
            key_field_hex(123, "key")


if __name__ == "__main__":
    unittest.main()
