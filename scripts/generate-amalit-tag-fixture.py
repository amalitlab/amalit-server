#!/usr/bin/env python3
"""#8231: the `amalit-*` twins of the four stored signing fixtures (the stored ones keep their `hadron-*` bytes).

Independent of the TypeScript builders: Python hashlib over the stored fixtures' own inputs, with only the first-line tag swapped
(and, for a grant, the terms document's tag, whose hash the payload repeats). Run with
`python3 -I scripts/generate-amalit-tag-fixture.py > src/modules/platform/lib/amalitTags8231.fixture.json`; the test pins the
output. Nothing in production signs these tags yet (QYE B): this fixture is the only proof their bytes verify.
"""
import base64, hashlib, json, os

LIB = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src', 'modules', 'platform', 'lib')
TAGS = {
    'hadron-signature-v3': 'amalit-signature-v3',
    'hadron-grant-signature-v1': 'amalit-grant-signature-v1',
    'hadron-grant-selection-signature-v1': 'amalit-grant-selection-signature-v1',
    'hadron-grant-terms-v1': 'amalit-grant-terms-v1',
}


def load(name):
    with open(os.path.join(LIB, name), encoding='utf8') as f:
        return json.load(f)


def swap_first(text, old, new):
    if not text.startswith(old + '\n'):
        raise ValueError('expected first line %r, found %r' % (old, text[:40]))
    return new + text[len(old):]


def finish(c, payload):
    raw = payload.encode('utf8')
    c['payloadUtf8'] = payload
    c['canonical'] = base64.b64encode(raw).decode().rstrip('=')
    d = hashlib.sha256(raw).digest()
    c['challengeHex'] = d.hex()
    c['challengeBase64url'] = base64.urlsafe_b64encode(d).decode().rstrip('=')
    return c


node = []
for c in load('signaturePayload.v3.fixture.json')['cases']:
    c = dict(c)
    node.append(finish(c, swap_first(c['payloadUtf8'], 'hadron-signature-v3', TAGS['hadron-signature-v3'])))

grant = []
for c in load('grantSignature.fixture.json')['cases']:
    c = dict(c)
    c['termsUtf8'] = swap_first(c['termsUtf8'], 'hadron-grant-terms-v1', TAGS['hadron-grant-terms-v1'])
    old_hash = c['termsHash']
    c['termsHash'] = hashlib.sha256(c['termsUtf8'].encode('utf8')).hexdigest()
    payload = swap_first(c['payloadUtf8'], 'hadron-grant-signature-v1', TAGS['hadron-grant-signature-v1'])
    if payload.count(old_hash) != 1:
        raise ValueError('expected the terms hash once in the payload of %r, found %d' % (c.get('name'), payload.count(old_hash)))
    grant.append(finish(c, payload.replace(old_hash, c['termsHash'])))

selection = []
for c in load('grantSelectionSignature.fixture.json')['cases']:
    c = dict(c)
    selection.append(finish(c, swap_first(c['payloadUtf8'], 'hadron-grant-selection-signature-v1', TAGS['hadron-grant-selection-signature-v1'])))

print(json.dumps({
    'description': '#8231: amalit-* twins of the stored signing fixtures. Same versions under a second prefix; structure unchanged.',
    'tags': TAGS, 'challengeAlgorithm': 'SHA-256', 'node': node, 'grant': grant, 'selection': selection,
}, indent=2, ensure_ascii=False))
