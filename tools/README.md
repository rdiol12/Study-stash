# PRD1 packer

Run this helper from the repository root:

```bash
python tools/make_prd.py --cert leaf.pem intermediate.pem --key private-key.pem --out device.prd --ack-not-official-prd
```

It requires the Python `cryptography` package. The output is the project's **custom PRD1 container**, not an official PlayReady provisioning file.

The helper normalizes PEM/DER certificates and a PEM/DER private key, checks that the private key matches the first (leaf) certificate, then writes the container. It does not verify certificate-chain signatures or establish certificate trust.

**Security:** the private key is written unencrypted into the output file. Protect the input key and generated PRD file accordingly. The extension currently stores the entire imported container in `chrome.storage.local` without encryption by this feature.
