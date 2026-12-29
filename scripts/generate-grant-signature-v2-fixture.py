#!/usr/bin/env python3
"""amalit-server#8365 item 2: generate src/modules/platform/lib/grantSignature.v2.fixture.json from cor:acl:140:09's
"Version 2: a nonce for each attempt" alone.

Independent of the TypeScript builder under test (src/modules/platform/lib/signing/grantPayload.ts): plain string
assembly and Python hashlib. The payload is v1's lines under the tag `amalit-grant-signature-v2`, plus one line,
`attempt <nonce>`, after the `request` line; UTF-8, LF after every line including the last. The nonce is the GRANT_SIGN
ceremony's id: 32 random bytes as 43 unpadded base64url characters. The challenge is the SHA-256 of the bytes.

Run with `python3 -I scripts/generate-grant-signature-v2-fixture.py > src/modules/platform/lib/grantSignature.v2.fixture.json`;
the test pins the output, so a change here that moves a byte fails it. v1's fixture (grantSignature.fixture.json) is not edited.
"""
import base64
import hashlib
import json
import sys

TAG = 'amalit-grant-signature-v2'


def nonce(raw):
    assert len(raw) == 32
    s = base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=')
    assert len(s) == 43
    return s


CASES = [
    # The spec's worked-example grant and request (v1's fixture), with an all-zero and an all-0xff ceremony id.
    {'name': 'worked-example-zero-nonce', 'grantId': 'cm3k9x2b00002ab12cd34ef57', 'recordVersion': 1,
     'termsHash': '0' * 64, 'requestId': 'Q2hhbGxlbmdlUmVxdWVzdA', 'attempt': nonce(bytes(32))},
    {'name': 'worked-example-ff-nonce', 'grantId': 'cm3k9x2b00002ab12cd34ef57', 'recordVersion': 1,
     'termsHash': '0' * 64, 'requestId': 'Q2hhbGxlbmdlUmVxdWVzdA', 'attempt': nonce(b'\xff' * 32)},
    # A later record version, a hex grant id, a request id with '-' and '_', and a nonce holding both too.
    {'name': 'version-7', 'grantId': '01a10408afb6716c80d6944e8845467b', 'recordVersion': 7,
     'termsHash': hashlib.sha256(b'amalit-server#8365').hexdigest(), 'requestId': 'AAAAAAAAAAAAAAAAAAA-_w',
     'attempt': nonce(bytes(range(0xe0, 0x100)))},
]


def payload(c):
    lines = [
        TAG,
        'grant ' + c['grantId'],
        'version ' + str(c['recordVersion']),
        'terms-hash ' + c['termsHash'],
        'request ' + c['requestId'],
        'attempt ' + c['attempt'],
    ]
    return ''.join(line + '\n' for line in lines).encode('utf-8')


out = {'tag': TAG, 'cases': []}
for c in CASES:
    b = payload(c)
    out['cases'].append({**c, 'payloadUtf8': b.decode('utf-8'), 'challengeHex': hashlib.sha256(b).hexdigest()})
json.dump(out, sys.stdout, indent=2, ensure_ascii=True)
sys.stdout.write('\n')
