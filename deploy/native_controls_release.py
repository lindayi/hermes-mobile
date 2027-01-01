"""Authorized dedicated-owner listener maintenance; never the shared gateway.

Safety depends on trusted OS/owner and exclusive bridge ingress, not on an
atomic native drain API or protection against another local bearer holder.
"""
import fcntl
import ast
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time
import uuid
from contextlib import closing
from . import self_deploy as bridge

NATIVE_DROPIN = Path('/home/lindayi/.config/systemd/user/hermes-mobile-api.service.d/60-native-controls.conf')
NATIVE_PYTHON = '/usr/local/lib/hermes-agent/venv/bin/python'
NATIVE_API = Path('/usr/local/lib/hermes-agent/gateway/platforms/api_server.py')
CONFIG = Path('/home/lindayi/.local/share/hermes-mobile-live/config.json')
PROC_ROOT = Path('/proc')
LEGACY_LAUNCHER = 'a3a28cf5d83688e69e335c816febfe11acfdd72631fff14f4203d97b81e77c22'
INSTALLED_API = 'fc59cdf675235aaaadbc9bc68eb7bcad5dbd9fd009908a5c575f0d307429b479'
NATIVE_DEPENDENCIES = {
    Path('/usr/local/lib/hermes-agent/agent/turn_facade_lease.py'): '2b6c320561b34bf8ac6be9ca1f6791a6f70e6536aff862fa4ec5d9944800ce95',
    Path('/usr/local/lib/hermes-agent/gateway/platforms/api_server_runs.py'): '7fdf0105a731dc1f69e60f11173c5ec02104b6724b90967b02b8dcafb9179627',
    Path('/usr/local/lib/hermes-agent/gateway/platforms/api_server_store.py'): '58d6a14bdd19c8b26665286ddbe3dd11875c061304f8db265ea6e652a80e863f',
    Path('/usr/local/lib/hermes-agent/run_agent.py'): '86370ebb23b110eaa34742baa523bd9c2fbca7f5b24627e75123486b531450d5',
    Path('/usr/local/lib/hermes-agent/agent/conversation_loop.py'): '3ef56283c6f9d5e018c492308f5ec87c82f5216b961849904494da2756b0fb3f',
    Path('/usr/local/lib/hermes-agent/agent/turn_context.py'): '8fdffe8baa607475762ba7cc234f1984913b8978cc77f991fdc91270d29d2c54',
    Path('/usr/local/lib/hermes-agent/agent/turn_finalizer.py'): '247f821932578550ba9b336c9badb474bc100bac1c9637b054321f73dc126fbe',
    Path('/usr/local/lib/hermes-agent/hermes_cli/lifecycle.py'): '7e1216e22723919920c59d9364c3a80cc77b4e7f007c739c8a28e714fc45e380',
    Path('/usr/local/lib/hermes-agent/agent/agent_runtime_helpers.py'): '53eb2326c17cdc770a03f6eaf124db38b8e6941c9bc629dbe4f314d0bd937089',
    Path('/usr/local/lib/hermes-agent/persistence/sqlite/authority/coordination.py'): '6033d61f5b77eabd0aa7110507a9f5f91d0a8e83987bec3364f6c9f6649c7de9',
    Path('/usr/local/lib/hermes-agent/persistence_assembly.py'): '55da64ce5d4313934ff0037e67a32d17cb883ffaf7c95a68fa111c9dccb498e3',
    Path('/usr/local/lib/hermes-agent/terminal_backends/process_registry.py'): 'f2eb4b794bf74b905bd90075ff4351df4cb60d5d9b2f0d0814f81306b30dc7d3',
    Path('/usr/local/lib/hermes-agent/agent/subagents/background.py'): '82c6cbbbf7775c3f73a3b5d26dfb84aad7e9e0eaf2342614212ea35bca003fdb',
    Path('/usr/local/lib/hermes-agent/agent/daemon_pool.py'): '1628c183e5d3d099db150feec8069af812565f4c807e154b11e9b628670c8b6c',
    Path('/usr/local/lib/hermes-agent/hermes_scope.py'): 'f4b6dbc73668f0740d134ed461c82e86f4e316828df3a3f9e6a5ca4483223059',
    Path('/usr/local/lib/hermes-agent/approval/gate.py'): '393b5e13010774ae0c6b537370a1d41996756d8b12412f07cf3af9e733ee541d',
    Path('/usr/local/lib/hermes-agent/agent/subagents/spawn.py'): 'ccd6ee9feca0eb9600b4e82512d9c9eac3dc871de29aea70e2fef76f586c8889',
    Path('/usr/local/lib/hermes-agent/agent/subagents/child_run.py'): 'da38759e4c86871281466b95afd84fc33af9dc2d81953fac2fce698f098748e0',
    Path('/usr/local/lib/hermes-agent/tools/clarify_tool.py'): 'd8f0a9357e2b444ffd4ef4663a0d8c0e42fabc3964b0d8b30b6e760cf330df0d',
    Path('/usr/local/lib/hermes-agent/hermes_state.py'): 'ba3dbac73838e2182d72088c8b90537bc26685e2e618d74ac756a3e5c5910715',
    Path('/usr/local/lib/hermes-agent/tools/process_registry.py'): 'de6f6ed4276037a6882afe7a70b0e7f7a7eb159fbed67fc5ec080837f52c5be2',
    Path('/usr/local/lib/hermes-agent/tools/daemon_pool.py'): '4204234f2a5dda806cfbcb371ebee416588df496a90f1f28e13469e72c1fd755',
    Path('/usr/local/lib/hermes-agent/tools/approval.py'): '1366c3ead4dbb2f7489cb1381dff74c04cdf505e2c373b89710be9045cf52d56',
    Path('/usr/local/lib/hermes-agent/persistence/sqlite/_backend.py'): '837bdd4327fa2f6b220a48c776ca800e21607ce9e47f9efc2fefbef7424ff830',
    Path('/usr/local/lib/hermes-agent/persistence/sqlite/_holder.py'): 'd21546dc35448735a22fbfd16b291866245ce2e333f6ef02714dedb36deec6ae',
    Path('/usr/local/lib/hermes-agent/persistence/sqlite/conversation/_store/sessions.py'): '6939a5322b5e7f133b37c09cfff20034de3758fae7a0baeff09e6ef87a232d8d',
    Path('/usr/local/lib/hermes-agent/persistence/sqlite/conversation/_store/retirement.py'): '6d74d3ecbd938cffcbbb19da2af61b06f11a592b635c1636507147a9a919fef5',
    Path('/usr/local/lib/hermes-agent/persistence/sqlite/conversation/_store/local.py'): 'b4bde4b8eddd3929ee20cd747132d9c5d475248938c053401ea47bbab9552f7f',
    Path('/usr/local/lib/hermes-agent/session_retention.py'): '0914be2370bbe29ddc9bde164894c1b2ec3c9c9dbc2fc763f01d56869160e0d5',
}
# Installed Hermes v0.20 family: baseline capture, drain and rollback only.
PRE_V108_INSTALLED_API = '187c92509b3769c04756f0dc800d3597ea891ea21262e8a32ceaf3972ac95300'
PRE_V108_NATIVE_DEPENDENCIES = {
    Path('/usr/local/lib/hermes-agent/run_agent.py'): 'fb58e81ac57c0f49370d72146d21250d1cfeaa0b964c9996e972954bbc343609',
    Path('/usr/local/lib/hermes-agent/agent/conversation_loop.py'): '9904134bef009978bf95477a7ba8663421448e3e7735e0ba041ca672dfd33b45',
    Path('/usr/local/lib/hermes-agent/agent/turn_context.py'): '4a65e543a0795c341fd7598ac42a40eb2d87da6637a3521ecc3a00096eb56896',
    Path('/usr/local/lib/hermes-agent/agent/turn_finalizer.py'): '8c6157b55abf936d6f413c3722c919e2a8a0f02439b3c99ba13f6b22063cab7f',
    Path('/usr/local/lib/hermes-agent/hermes_cli/lifecycle.py'): 'e820ed8114d7062d53223113cc053c737d4ced6b624ce1fbe88f79ad8b2a26bd',
    Path('/usr/local/lib/hermes-agent/agent/agent_runtime_helpers.py'): '6634b15aa5ab3d73a0f17e1d77adccbd605e3a3944b0c60adb6d84dedca9ea05',
    Path('/usr/local/lib/hermes-agent/hermes_state.py'): '70c69963f39902bad1b3ed1b943aaa1dc195b986ebd267fe1b0ce49a0c6d6723',
    Path('/usr/local/lib/hermes-agent/tools/process_registry.py'): '5eace294ba298a08ff2a5e0503a75720f5eb2bf9c3117e2588746f207ab915a9',
    Path('/usr/local/lib/hermes-agent/tools/async_delegation.py'): 'eadedad768e3b327bfa9755daf8b0ee00f330ce3f787336986d8b50dad5f9391',
    Path('/usr/local/lib/hermes-agent/tools/daemon_pool.py'): '148a18c801a28f4fb5a96eb20399052245599413a349d7df2fd0b4643ae910dc',
    Path('/usr/local/lib/hermes-agent/tools/approval.py'): '266ce183b1adced097b29df7b2c4a15bde0f86c9a24f6d887339675f4011b903',
    Path('/usr/local/lib/hermes-agent/tools/delegate_tool.py'): '9559ddd8d407cf8d321b8751c714a9f221dd8bd7f09cd016274c5b830940f385',
    Path('/usr/local/lib/hermes-agent/tools/clarify_tool.py'): 'bbd37f211baa1a1fd1e79cf7ce9a553cbdc92459f5436d37ed04ea8d232dbcd4',
}
TERMINAL = {'completed', 'failed', 'cancelled'}


def _full_sha(value):
    return (type(value) is str and len(value) == 40
            and all(char in '0123456789abcdef' for char in value))


APPROVED_CONTROL_HASHES = {
    'backend/native_controls_service.py': '6a6284a4cd8361bc4f46db1ea80871efa7a3097d0d08096c0d3315db95018882',
    'backend/native_run_controls.py': '07157d58c5db130bca72dae2d52427495d6bf85c4e353e0df597d4916ede7394',
    'backend/native_api_service.py':
        '91e94e5b70f617b6711f4f733213034097fa6f267b261b152a181097d5b32f35',
    'backend/native_maintenance.py': '127bb6da08993fced72aa59aa47f142b5c7a46fe2ac8db84046d9a70060f60f2',
    'backend/native_session_deletion.py': 'bb8b7a707ebe26ed7d34b5fc67179116608ae4d09f87d068ce8b27c1858330d1',
    'backend/native_notifications.py': 'e14e54e598ed0a6a3032fa839e733b4c4ef5b7a3b0e75e3ae4545a9bea13b020',
}

# Exact v1.0.8 family that never asked for approval in a chat; retained for drain/rollback.
PRE_ASK_CONTROL_HASHES = {
    'backend/native_controls_service.py': 'be448901e5fdb3c2388ebb4119804a6a33580eb6f6ea58652f4d686460960523',
    'backend/native_run_controls.py': '07157d58c5db130bca72dae2d52427495d6bf85c4e353e0df597d4916ede7394',
    'backend/native_api_service.py':
        '91e94e5b70f617b6711f4f733213034097fa6f267b261b152a181097d5b32f35',
    'backend/native_maintenance.py': '127bb6da08993fced72aa59aa47f142b5c7a46fe2ac8db84046d9a70060f60f2',
    'backend/native_session_deletion.py': 'bb8b7a707ebe26ed7d34b5fc67179116608ae4d09f87d068ce8b27c1858330d1',
    'backend/native_notifications.py': 'e14e54e598ed0a6a3032fa839e733b4c4ef5b7a3b0e75e3ae4545a9bea13b020',
}

# Exact first v1.0.8 family, which also wrote gateway_state.json; retained for drain/rollback.
PRE_STATUS_CONTROL_HASHES = {
    'backend/native_controls_service.py': 'f0b27766bb923976cc97dccacd54005989f74e026a6ecc2f167817a248ee24ab',
    'backend/native_run_controls.py': '07157d58c5db130bca72dae2d52427495d6bf85c4e353e0df597d4916ede7394',
    'backend/native_api_service.py':
        '91e94e5b70f617b6711f4f733213034097fa6f267b261b152a181097d5b32f35',
    'backend/native_maintenance.py': '127bb6da08993fced72aa59aa47f142b5c7a46fe2ac8db84046d9a70060f60f2',
    'backend/native_session_deletion.py': 'bb8b7a707ebe26ed7d34b5fc67179116608ae4d09f87d068ce8b27c1858330d1',
    'backend/native_notifications.py': 'e14e54e598ed0a6a3032fa839e733b4c4ef5b7a3b0e75e3ae4545a9bea13b020',
}

# Exact live family on Hermes v0.20, retained for drain/rollback of the v1.0.8 upgrade.
PRE_V108_CONTROL_HASHES = {
    'backend/native_controls_service.py': 'f0b27766bb923976cc97dccacd54005989f74e026a6ecc2f167817a248ee24ab',
    'backend/native_run_controls.py': 'dea26481acb1eea4b740ce311fa225bdc1ede8fc7936e253ae1999d9558cf013',
    'backend/native_api_service.py': 'a3a28cf5d83688e69e335c816febfe11acfdd72631fff14f4203d97b81e77c22',
    'backend/native_maintenance.py': 'e79cfee2bf8d32c3f51dd3ee9247e23029376e10c5e55ea21aa373d6d72535c5',
    'backend/native_session_deletion.py': '182246c696c5f409f9d6feafedbcd10278c938ad9b3bc858804ef3d49d15e0f6',
    'backend/native_notifications.py': '230ab537cda34e2f8f497ce92a435b393a2cfc270638f1417213c6bc0a466610',
}

# Exact source family immediately before model controls, retained for rollback.
PRE_MODEL_CONTROL_HASHES = {
    'backend/native_controls_service.py': 'f0b27766bb923976cc97dccacd54005989f74e026a6ecc2f167817a248ee24ab',
    'backend/native_run_controls.py': 'd8af6f7687c7d75b0c148b0572f7f4c13c1ac9bedc295e59719a7a3ee43f5058',
    'backend/native_api_service.py':
        'a3a28cf5d83688e69e335c816febfe11acfdd72631fff14f4203d97b81e77c22',
    'backend/native_maintenance.py': 'e79cfee2bf8d32c3f51dd3ee9247e23029376e10c5e55ea21aa373d6d72535c5',
    'backend/native_session_deletion.py': '182246c696c5f409f9d6feafedbcd10278c938ad9b3bc858804ef3d49d15e0f6',
    'backend/native_notifications.py': '230ab537cda34e2f8f497ce92a435b393a2cfc270638f1417213c6bc0a466610',
}

# Exact pre-photo source set, retained for drain/rollback.
PRE_PHOTO_CONTROL_HASHES = {
    'backend/native_controls_service.py': 'f0b27766bb923976cc97dccacd54005989f74e026a6ecc2f167817a248ee24ab',
    'backend/native_run_controls.py': '564f0ab912a1d138f2ac5b1271935ef5aa2c99cdd2ab48d0527363f1a031e65c',
    'backend/native_api_service.py':
        'a3a28cf5d83688e69e335c816febfe11acfdd72631fff14f4203d97b81e77c22',
    'backend/native_maintenance.py': 'e79cfee2bf8d32c3f51dd3ee9247e23029376e10c5e55ea21aa373d6d72535c5',
    'backend/native_session_deletion.py': '182246c696c5f409f9d6feafedbcd10278c938ad9b3bc858804ef3d49d15e0f6',
    'backend/native_notifications.py': '230ab537cda34e2f8f497ce92a435b393a2cfc270638f1417213c6bc0a466610',
}

# Exact pre-clarification source set, retained for drain/rollback.
PRE_CLARIFICATION_CONTROL_HASHES = {
    'backend/native_controls_service.py': 'f0b27766bb923976cc97dccacd54005989f74e026a6ecc2f167817a248ee24ab',
    'backend/native_run_controls.py': '6e3a8796028925ea771bf90b2b97ba1fd7a47cbbd979a71e9be7fb525c129b16',
    'backend/native_api_service.py':
        'a3a28cf5d83688e69e335c816febfe11acfdd72631fff14f4203d97b81e77c22',
    'backend/native_maintenance.py': 'e083b0941b2b849559cd685d946ed10fb14a87128cf8ea2d125f77cb38ce434b',
    'backend/native_session_deletion.py': '182246c696c5f409f9d6feafedbcd10278c938ad9b3bc858804ef3d49d15e0f6',
    'backend/native_notifications.py': '230ab537cda34e2f8f497ce92a435b393a2cfc270638f1417213c6bc0a466610',
}

# Exact immediately prior version, retained for rollback.
PRE_ROUTING_CONTROL_HASHES = {
    'backend/native_controls_service.py': 'f0b27766bb923976cc97dccacd54005989f74e026a6ecc2f167817a248ee24ab',
    'backend/native_run_controls.py': '6e3a8796028925ea771bf90b2b97ba1fd7a47cbbd979a71e9be7fb525c129b16',
    'backend/native_api_service.py':
        'a3a28cf5d83688e69e335c816febfe11acfdd72631fff14f4203d97b81e77c22',
    'backend/native_maintenance.py': 'e083b0941b2b849559cd685d946ed10fb14a87128cf8ea2d125f77cb38ce434b',
    'backend/native_session_deletion.py': '182246c696c5f409f9d6feafedbcd10278c938ad9b3bc858804ef3d49d15e0f6',
    'backend/native_notifications.py': '0159fbdd02705469853f51be7bb32479ea9e2fa0d6fdbc6789253d3b3c1c85fe',
}

# Exact immediate pre-timeout-fix source set, retained for drain/rollback.
TIMEOUT_BASELINE_CONTROL_HASHES = {
    'backend/native_controls_service.py': 'f0b27766bb923976cc97dccacd54005989f74e026a6ecc2f167817a248ee24ab',
    'backend/native_run_controls.py': '5107e54ed631fe2579efe2fb50c6a8ba1e9e3616c4fcd1d0e8ead2f7f29445d9',
    'backend/native_api_service.py':
        'a3a28cf5d83688e69e335c816febfe11acfdd72631fff14f4203d97b81e77c22',
    'backend/native_maintenance.py': 'e083b0941b2b849559cd685d946ed10fb14a87128cf8ea2d125f77cb38ce434b',
    'backend/native_session_deletion.py': '182246c696c5f409f9d6feafedbcd10278c938ad9b3bc858804ef3d49d15e0f6',
    'backend/native_notifications.py': '0159fbdd02705469853f51be7bb32479ea9e2fa0d6fdbc6789253d3b3c1c85fe',
}

PREVIOUS_CONTROL_HASHES = {
    'backend/native_controls_service.py': '1d9a23a567c8896cd1f2c69f9e111e9c9be6297f5b7bfe773426891bd1354969',
    'backend/native_run_controls.py': '5107e54ed631fe2579efe2fb50c6a8ba1e9e3616c4fcd1d0e8ead2f7f29445d9',
    'backend/native_api_service.py':
        'a3a28cf5d83688e69e335c816febfe11acfdd72631fff14f4203d97b81e77c22',
    'backend/native_maintenance.py': '94feb8767f7bbbe5a641ad835712f0468b53e019a478d4887f18f0cfb0ed437a',
}


def _clarification_version(source_hashes):
    for family, version in (
            (APPROVED_CONTROL_HASHES, 1),
            (PRE_ASK_CONTROL_HASHES, 1),
            (PRE_STATUS_CONTROL_HASHES, 1),
            (PRE_V108_CONTROL_HASHES, 1),
            (PRE_MODEL_CONTROL_HASHES, 1),
            (PRE_PHOTO_CONTROL_HASHES, 1),
            (PRE_CLARIFICATION_CONTROL_HASHES, 0),
            (PRE_ROUTING_CONTROL_HASHES, 0),
            (TIMEOUT_BASELINE_CONTROL_HASHES, 0),
            (PREVIOUS_CONTROL_HASHES, 0)):
        if source_hashes == family:
            return version
    raise RuntimeError('Unknown native control source-version baseline')


def _photo_version(source_hashes):
    # Reuse the complete-family allowlist; partial/mixed maps are never old versions.
    _clarification_version(source_hashes)
    return int(source_hashes in (
        APPROVED_CONTROL_HASHES, PRE_ASK_CONTROL_HASHES, PRE_STATUS_CONTROL_HASHES,
        PRE_V108_CONTROL_HASHES, PRE_MODEL_CONTROL_HASHES))


def _model_controls_version(source_hashes):
    _clarification_version(source_hashes)
    return int(source_hashes in (
        APPROVED_CONTROL_HASHES, PRE_ASK_CONTROL_HASHES, PRE_STATUS_CONTROL_HASHES,
        PRE_V108_CONTROL_HASHES))


def required_runtime(source_hashes):
    """Never a mixture: v1.0.8 controls need v1.0.8, every older family needs v0.20."""
    return 'v1.0.8' if source_hashes in (
        APPROVED_CONTROL_HASHES, PRE_ASK_CONTROL_HASHES, PRE_STATUS_CONTROL_HASHES) else 'v0.20'


# One attempt a second. The gateway refreshes its shared status record once a minute.
VERIFY_ATTEMPTS = 90
STATUS_FAULT = {'state_db': 'ok', 'session_store': 'ok', 'config': 'ok', 'model': 'ok',
                'disk': 'ok', 'gateway': 'degraded', 'background_queues': 'ok'}


def healthy(health, source_hashes):
    """Accept only the known fault of the first v1.0.8 family, never one of a candidate.

    That family replaces the gateway's status record, so its own gateway check says
    'starting' most of the time. Every other check must still pass.
    """
    if health.get('status') == 'ok':
        return True
    try:
        checks = health['readiness']['checks']
        return (source_hashes == PRE_STATUS_CONTROL_HASHES and health['status'] == 'degraded'
                and {name: check['status'] for name, check in checks.items()} == STATUS_FAULT
                and checks['gateway']['state'] == 'starting')
    except (AttributeError, KeyError, TypeError):
        return False


def installed_runtimes():
    """Names of the complete installed Hermes families on disk; fail closed on any other."""
    def matches(dependencies):
        try:
            return all(hashlib.sha256(path.read_bytes()).hexdigest() == digest
                       for path, digest in dependencies.items())
        except FileNotFoundError:
            return False
    families = {'v1.0.8': (INSTALLED_API, NATIVE_DEPENDENCIES),
                'v0.20': (PRE_V108_INSTALLED_API, PRE_V108_NATIVE_DEPENDENCIES)}
    known = {name for name, (_, dependencies) in families.items() if matches(dependencies)}
    if not known:
        raise RuntimeError('Unknown installed native dependency')
    api = hashlib.sha256(NATIVE_API.read_bytes()).hexdigest()
    known = {name for name in known if families[name][0] == api}
    if not known:
        raise RuntimeError('Unknown installed native implementation')
    return known


def attested_controls(root):
    """Runtime/rollback approval accepts only one complete known source set."""
    from backend.model_controls import (
        _CONTROL_HASHES, _PRE_ASK_CONTROL_HASHES, _PRE_STATUS_CONTROL_HASHES, _PRE_V108_CONTROL_HASHES, _PRE_MODEL_CONTROL_HASHES, _PRE_PHOTO_CONTROL_HASHES,
        _PRE_CLARIFICATION_CONTROL_HASHES, _PRE_ROUTING_CONTROL_HASHES, _PREVIOUS_CONTROL_HASHES,
        _TIMEOUT_BASELINE_CONTROL_HASHES, _control_source_hashes)
    actual = _control_source_hashes(root)
    if (set(APPROVED_CONTROL_HASHES) != {
                'backend/native_controls_service.py', 'backend/native_run_controls.py',
                'backend/native_api_service.py', 'backend/native_maintenance.py',
                'backend/native_session_deletion.py', 'backend/native_notifications.py'}
            or set(PRE_ROUTING_CONTROL_HASHES) != set(APPROVED_CONTROL_HASHES)
            or set(PRE_MODEL_CONTROL_HASHES) != set(APPROVED_CONTROL_HASHES)
            or set(PRE_CLARIFICATION_CONTROL_HASHES) != set(APPROVED_CONTROL_HASHES)
            or set(PREVIOUS_CONTROL_HASHES) != {
                'backend/native_controls_service.py', 'backend/native_run_controls.py',
                'backend/native_api_service.py', 'backend/native_maintenance.py'}
            or _CONTROL_HASHES != APPROVED_CONTROL_HASHES
            or _PRE_ASK_CONTROL_HASHES != PRE_ASK_CONTROL_HASHES
            or set(PRE_ASK_CONTROL_HASHES) != set(APPROVED_CONTROL_HASHES)
            or _PRE_STATUS_CONTROL_HASHES != PRE_STATUS_CONTROL_HASHES
            or set(PRE_STATUS_CONTROL_HASHES) != set(APPROVED_CONTROL_HASHES)
            or _PRE_V108_CONTROL_HASHES != PRE_V108_CONTROL_HASHES
            or set(PRE_V108_CONTROL_HASHES) != set(APPROVED_CONTROL_HASHES)
            or _PRE_MODEL_CONTROL_HASHES != PRE_MODEL_CONTROL_HASHES
            or _PRE_PHOTO_CONTROL_HASHES != PRE_PHOTO_CONTROL_HASHES
            or set(PRE_PHOTO_CONTROL_HASHES) != set(APPROVED_CONTROL_HASHES)
            or _PRE_ROUTING_CONTROL_HASHES != PRE_ROUTING_CONTROL_HASHES
            or _PRE_CLARIFICATION_CONTROL_HASHES != PRE_CLARIFICATION_CONTROL_HASHES
            or _PREVIOUS_CONTROL_HASHES != PREVIOUS_CONTROL_HASHES
            or set(TIMEOUT_BASELINE_CONTROL_HASHES) != set(APPROVED_CONTROL_HASHES)
            or _TIMEOUT_BASELINE_CONTROL_HASHES != TIMEOUT_BASELINE_CONTROL_HASHES
            or actual not in (APPROVED_CONTROL_HASHES, PRE_ASK_CONTROL_HASHES, PRE_STATUS_CONTROL_HASHES, PRE_V108_CONTROL_HASHES, PRE_MODEL_CONTROL_HASHES, PRE_PHOTO_CONTROL_HASHES, PRE_CLARIFICATION_CONTROL_HASHES,
                              PRE_ROUTING_CONTROL_HASHES,
                              TIMEOUT_BASELINE_CONTROL_HASHES, PREVIOUS_CONTROL_HASHES)):
        raise RuntimeError('Native controls do not match approved source version')
    return actual


def approved_controls(root):
    try:
        tree = ast.parse((root / 'backend/model_controls.py').read_bytes())
        for name, expected in (('_CONTROL_HASHES', APPROVED_CONTROL_HASHES),
                               ('_PRE_ASK_CONTROL_HASHES', PRE_ASK_CONTROL_HASHES),
                               ('_PRE_STATUS_CONTROL_HASHES', PRE_STATUS_CONTROL_HASHES),
                               ('_PRE_V108_CONTROL_HASHES', PRE_V108_CONTROL_HASHES),
                               ('_PRE_MODEL_CONTROL_HASHES', PRE_MODEL_CONTROL_HASHES),
                               ('_PRE_PHOTO_CONTROL_HASHES', PRE_PHOTO_CONTROL_HASHES),
                               ('_PRE_CLARIFICATION_CONTROL_HASHES', PRE_CLARIFICATION_CONTROL_HASHES),
                               ('_PRE_ROUTING_CONTROL_HASHES', PRE_ROUTING_CONTROL_HASHES),
                               ('_PREVIOUS_CONTROL_HASHES', PREVIOUS_CONTROL_HASHES),
                               ('_TIMEOUT_BASELINE_CONTROL_HASHES', TIMEOUT_BASELINE_CONTROL_HASHES)):
            constants = [ast.literal_eval(node.value) for node in tree.body
                         if isinstance(node, ast.Assign) and any(
                             isinstance(t, ast.Name) and t.id == name for t in node.targets)]
            if constants != [expected]:
                raise ValueError()
        actual = attested_controls(root)
        if actual != APPROVED_CONTROL_HASHES:
            raise ValueError()
    except (OSError, SyntaxError, ValueError, TypeError):
        raise RuntimeError('Native controls do not match approved hashes/constants') from None
    return actual


def require_controls_capabilities(caps, *, session_delete_version, notification_version=0,
                                  clarification_version=0, photo_version=0,
                                  model_controls_version=0):
    """Capabilities must agree with the independently attested source version."""
    try:
        if (type(notification_version) is not int or notification_version not in (0, 1)
                or type(clarification_version) is not int or clarification_version not in (0, 1)
                or type(photo_version) is not int or photo_version not in (0, 1)
                or type(model_controls_version) is not int or model_controls_version not in (0, 1)):
            raise ValueError()
        if model_controls_version == 0:
            if 'mobile_model_controls' in caps:
                raise ValueError()
        elif json.dumps(caps['mobile_model_controls'], sort_keys=True, allow_nan=False) != json.dumps(
                dict(version=1, reasoning_efforts=True, context_tiers=False), sort_keys=True):
            raise ValueError()
        if photo_version == 0:
            if 'mobile_photos' in caps:
                raise ValueError()
        elif json.dumps(caps['mobile_photos'], sort_keys=True, allow_nan=False) != json.dumps(
                dict(version=1, max_images=4, max_image_bytes=2097152,
                     max_request_bytes=20000000, private_persistence=True), sort_keys=True):
            raise ValueError()
        if notification_version == 0:
            if 'mobile_notifications' in caps:
                raise ValueError()
        elif json.dumps(caps['mobile_notifications'], sort_keys=True, allow_nan=False) != json.dumps(
                dict(version=1, delivery='durable-inbox', automatic_model_wake=False), sort_keys=True):
            raise ValueError()
        run_controls = dict(version=1, steering=True, live_commentary=True)
        if clarification_version:
            run_controls['clarifications'] = True
        for name, expected in (
                ('mobile_run_controls', run_controls),
                ('mobile_native_maintenance', dict(version=1, scope='dedicated-listener', atomic_drain=False))):
            if json.dumps(caps[name], sort_keys=True, allow_nan=False) != json.dumps(expected, sort_keys=True):
                raise ValueError()
        features = caps.get('features', {})
        if not isinstance(features, dict) or 'mobile_notifications' in features:
            raise ValueError()
        if session_delete_version == 0:
            if 'mobile_session_delete_version' in features:
                raise ValueError()
        else:
            version = features.get('mobile_session_delete_version')
            if type(version) is not int or version != 1:
                raise ValueError()
    except (KeyError, TypeError, ValueError):
        raise RuntimeError('Native controls capabilities do not match source version') from None


BRIDGE_UVICORN = Path('/home/lindayi/projects/hermes-mobile/.venv/bin/uvicorn')
PRE_PHOTO_LOCK = '1e912f6160c68f3ebb56a51da95af013875d0b4690434fe52fcd3f6b115de095'
PHOTO_LOCK = 'ae9402d803d936191d63d62c8d0f577df1303777d7fd9f03eca6191f41804e04'
PHOTO_DEPENDENCY_PROBE = '''\
from importlib.metadata import version
from io import BytesIO
import PIL
from PIL import Image, ImageOps
if PIL.__version__ != '12.3.0' or version('Pillow') != '12.3.0':
    raise RuntimeError('Pillow 12.3.0 required')
for fmt in ('JPEG', 'PNG', 'WEBP'):
    data = BytesIO()
    Image.new('RGB', (2, 2), (32, 64, 96)).save(data, format=fmt)
    data.seek(0)
    with Image.open(data) as image:
        image.verify()
    data.seek(0)
    with Image.open(data) as image:
        image.load()
        if image.format != fmt or image.size != (2, 2):
            raise RuntimeError('Pillow decoder mismatch')
        ImageOps.exif_transpose(image).convert('RGB').load()
print('Pillow 12.3.0 JPEG PNG WEBP OK')
'''


def require_bridge_photo_dependency(root, *, run):
    """Probe the existing bridge venv, never the worker/test/native interpreter."""
    def identity():
        pid = run(['systemctl', '--user', 'show', 'hermes-mobile.service',
                   '--property=MainPID', '--value'], check=True, capture_output=True,
                  text=True, timeout=10).stdout.strip()
        if not pid.isdigit() or int(pid) <= 0:
            raise ValueError('Unknown bridge PID')
        proc = PROC_ROOT / pid
        command = (proc / 'cmdline').read_bytes().split(b'\0')
        python = Path(os.fsdecode(command[0]))
        expected = [str(python), str(BRIDGE_UVICORN), 'backend.serve:create_app',
                    '--factory', '--host', '127.0.0.1', '--port', '9120',
                    '--proxy-headers', '--forwarded-allow-ips=127.0.0.1', '--no-access-log']
        with BRIDGE_UVICORN.open('rb') as launcher:
            shebang = launcher.readline(4096).rstrip(b'\n')
        if (not python.is_absolute() or python.parent != BRIDGE_UVICORN.parent
                or python.name not in ('python', 'python3', 'python3.12', 'python3.14')
                or command != [os.fsencode(arg) for arg in expected] + [b'']
                or shebang != b'#!' + os.fsencode(python)
                or proc.stat().st_uid != os.getuid()
                or (proc / 'cwd').resolve(strict=True) != root
                or (proc / 'exe').resolve(strict=True) != python.resolve(strict=True)):
            raise ValueError('Unknown bridge interpreter binding')
        return pid, NativeProbe._start_ticks(int(pid)), str(python), command

    try:
        before = identity()
        # Keep the venv path: resolving its symlink would invoke system Python.
        result = run([before[2], '-I', '-B', '-c', PHOTO_DEPENDENCY_PROBE],
                     check=True, capture_output=True, text=True, timeout=15, cwd=root)
        if (getattr(result, 'returncode', None) != 0
                or getattr(result, 'stdout', None) != 'Pillow 12.3.0 JPEG PNG WEBP OK\n'
                or identity() != before):
            raise ValueError('Missing positive Pillow/bridge identity proof')
    except (OSError, ValueError, IndexError, RuntimeError, subprocess.SubprocessError) as error:
        raise RuntimeError('Bridge Pillow 12.3.0 dependency verification failed') from error


def deploy(paths, *, checks, verify, native, native_dropin=NATIVE_DROPIN,
           run=subprocess.run, sleep=time.sleep, idle_timeout=1800,
           bootstrap_dedicated_native=False, probe=None, handoff=None,
           rollback_verify=None, hosted_run_id=None, local_full_checks=False,
           expected_source_sha=None):
    """One lock and one candidate, with owner-gated verified rollback.

    Notification candidates require synchronous callbacks:
    handoff(stage) proves durable retention in the existing private outbox after
    drain and before publication/restarts; it never mutates SDK source or registry.
    probe(stage) proves delivery receipts after activation.
    rollback_verify(old, baseline) proves captured notification evidence before
    either abort path reopens admission.
    All callbacks run under the same deployment lock and owned admission gate.
    Capture (when supplied), handoff, probe and rollback verification must return
    literal True only after completing their proof; no-op/truthy values fail closed.
    """
    if (type(local_full_checks) is not bool
            or (hosted_run_id is None) == (not local_full_checks)
            or (hosted_run_id is not None
                and (type(hosted_run_id) is not int or hosted_run_id <= 0))
            or (expected_source_sha is not None and not _full_sha(expected_source_sha))
            or (hosted_run_id is not None and expected_source_sha is None)
            or (local_full_checks and not callable(checks))):
        raise ValueError('Select exactly one valid native validation mode')
    from .git_source import preflight
    git_sha = preflight(paths, service_run=run, extra_paths=(native_dropin,))
    if expected_source_sha is not None and git_sha != expected_source_sha:
        raise RuntimeError('Source no longer matches scheduled source SHA')
    from .assets import checked_path, publish_assets, restore_assets, _assets
    from backend.runs import RunJournal, RunConflict
    for path in (paths.source, paths.state, paths.webroot, paths.database, paths.dropin,
                 native_dropin, *(paths.state / n for n in
                 ('deploy.lock', 'status.json', 'releases', 'backups', 'recovery'))):
        checked_path(path)
    current = paths.state / 'current'
    if not current.is_symlink():
        raise RuntimeError('Existing immutable bridge baseline required')
    old = current.resolve(strict=True)
    if old.parent != paths.state / 'releases' or not old.is_dir():
        raise RuntimeError('Invalid current release binding')
    checked_path(old)
    if not paths.database.is_file():
        raise RuntimeError('Existing journal database required')
    paths.state.mkdir(parents=True, exist_ok=True, mode=0o700)
    paths.state.chmod(0o700)
    with (paths.state / 'deploy.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('A deployment is already running') from None
        status = paths.state / 'status.json'
        prior = json.loads(status.read_text()) if status.exists() else {}
        if prior.get('status') == 'rollback_failed':
            raise RuntimeError('Failed rollback requires operator recovery; gate remains closed')
        release_id = uuid.uuid4().hex
        hosted_status = {}
        validation_mode = 'hosted-artifact' if hosted_run_id is not None else 'local-full-checks'
        def report(state, **extra):
            record = dict(status=state, release=release_id, git_sha=git_sha,
                          validation_mode=validation_mode, **hosted_status)
            record.update(extra)
            bridge.atomic_write(status, json.dumps(record))
        report('running')
        try:
            stage = bridge.stage_release(paths.source, paths.state / 'releases' / release_id,
                                         git_sha=git_sha)
            candidate_hashes = approved_controls(stage)
            if 'backend/native_notifications.py' in candidate_hashes and not callable(probe):
                raise RuntimeError('Notification release requires operator delivery receipt verification')
            if 'backend/native_notifications.py' in candidate_hashes and not callable(handoff):
                raise RuntimeError('Notification release requires operator pre-restart handoff')
            if 'backend/native_notifications.py' in candidate_hashes and not callable(rollback_verify):
                raise RuntimeError('Notification release requires rollback preservation verification')
            protected = tuple(n for n in bridge.PROTECTED if n not in
                              ('backend/native_controls_service.py', 'backend/native_run_controls.py',
                               'backend/native_maintenance.py', 'backend/native_session_deletion.py',
                               'backend/native_notifications.py'))
            candidate_protected = bridge.fingerprints(stage, protected)
            baseline_protected = bridge.fingerprints(old, protected)
            photo_transition = candidate_protected != baseline_protected
            if photo_transition and (
                    baseline_protected.get('requirements.lock') != PRE_PHOTO_LOCK
                    or candidate_protected != {**baseline_protected, 'requirements.lock': PHOTO_LOCK}):
                raise RuntimeError('Unsupported protected dependency/native change')
            for name in ('backend/native_controls_service.py', 'backend/native_run_controls.py'):
                if not (stage / name).is_file():
                    raise RuntimeError('Native controls candidate incomplete')
            if hosted_run_id is None:
                from .frontend_release import build_frontend
                build_frontend(stage / 'frontend', stage / 'public')
            else:
                import tempfile
                from .release_artifact import acquire_verified_bundle
                with tempfile.TemporaryDirectory(prefix='verified-', dir=paths.state) as temporary:
                    evidence = acquire_verified_bundle(
                        paths.source, hosted_run_id, Path(temporary) / 'bundle', run=run)
                    hosted_status = bridge.stage_verified_bundle(
                        stage, evidence, git_sha, hosted_run_id)
                report('running')
            names = (*bridge.SOURCE_TREES, *bridge.SOURCE_FILES, 'public')
            frozen = bridge.fingerprints(stage, names)
            if hosted_run_id is None:
                checks(stage)
            else:
                bridge.run_host_checks(paths, stage, run=run)
            if bridge.fingerprints(stage, names) != frozen:
                raise RuntimeError('Staged source changed during checks')
            # Strict existing public verifier BEFORE admission or service mutation.
            saved_assets = _assets(paths.webroot)
            verify(old, True)
            if photo_transition:
                require_bridge_photo_dependency(old, run=run)
            baseline = native.capture(old, bootstrap_dedicated_native)
            baseline['gate_owner'] = release_id
            saved = {str(p): p.read_bytes() if p.exists() else None for p in (paths.dropin, native_dropin)}
            for content in saved.values():
                if content is not None:
                    content.decode('utf-8')  # Reject invalid systemd text before mutation.
            recovery = checked_path(paths.state / 'recovery' / release_id)
            recovery.parent.mkdir(exist_ok=True, mode=0o700)
            recovery.parent.chmod(0o700)
            recovery.mkdir(mode=0o700)
            snapshot = checked_path(recovery / 'native-rollback.json')
            bridge.atomic_write(snapshot, json.dumps(
                dict(current=str(old), dropins={name: None if data is None else
                     base64.b64encode(data).decode('ascii') for name, data in saved.items()},
                     dropin_encoding='base64', native=baseline)))
            snapshot.chmod(0o600)
            journal = RunJournal(paths.database)
            with closing(journal.connect()) as db, db:
                db.execute('BEGIN IMMEDIATE')
                if db.execute('SELECT 1 FROM deployment_gate').fetchone():
                    raise RunConflict('A deployment is already in progress')
                db.execute('INSERT INTO deployment_gate VALUES(1,?)', (release_id,))
                draining = tuple(row[0] for row in db.execute(
                    "SELECT id FROM runs WHERE profile='default' AND status NOT IN ('completed','failed','cancelled')"))
        except Exception as error:
            report('failed', error=str(error))
            raise
        backup = paths.state / 'backups' / release_id
        switched = False
        try:
            prepare_handoff = getattr(handoff, 'capture', None)
            if prepare_handoff is not None:
                if not callable(prepare_handoff):
                    raise RuntimeError('Invalid native notification handoff preparation')
                if prepare_handoff(baseline) is not True:
                    raise RuntimeError('Native notification capture did not verify')
            bridge.wait_idle(journal, timeout=idle_timeout, sleep=sleep)
            with closing(journal.connect()) as db:
                required_ids = tuple(dict.fromkeys(
                    row[0] for rid in draining for row in db.execute(
                        'SELECT upstream_id FROM runs WHERE id=? AND upstream_id IS NOT NULL', (rid,))))
            deadline = time.monotonic() + idle_timeout
            while not native.idle(journal, baseline, required_ids=required_ids):
                if time.monotonic() >= deadline:
                    raise RuntimeError('Native idle wait timed out')
                sleep(1)
            if handoff is not None:
                if handoff(stage) is not True:
                    raise RuntimeError('Native notification handoff did not verify')
            if bridge.fingerprints(stage, names) != frozen:
                raise RuntimeError('Staged source changed after checks')
            if handoff is not None and not native.idle(journal, baseline, required_ids=required_ids):
                # Do not wait/retry the copy if work or identity changed after it.
                raise RuntimeError('Native activity changed after handoff')
            publish_assets(stage / 'public', paths.webroot, backup)
            switched = True  # Includes partial pointer/dropin write failures.
            bridge.point_current(current, stage)
            bridge.atomic_write(paths.dropin, '[Service]\nWorkingDirectory=' + str(stage) + '\nNoNewPrivileges=yes\n')
            bridge.atomic_write(native_dropin, '[Service]\nWorkingDirectory=' + str(stage) +
                                '\nExecStart=\nExecStart=' + NATIVE_PYTHON + ' ' +
                                str(stage / 'backend/native_controls_service.py') + '\nNoNewPrivileges=yes\n')
            run(['systemctl', '--user', 'daemon-reload'], check=True)
            for service in ('hermes-mobile-api.service', 'hermes-mobile.service'):
                run(['systemctl', '--user', 'restart', service], check=True)
            native.verify(stage)
            verify(stage, True)
            if probe is not None:
                # Notification candidates require this operator-supplied proof:
                # drain the old backlog to real web receipts before reopening
                # deletion/admission. Native readiness proves retention only.
                if probe(stage) is not True:
                    raise RuntimeError('Native notification receipt verification did not pass')
            if bridge.fingerprints(stage, names) != frozen:
                raise RuntimeError('Staged source changed during activation')
        except Exception as error:
            try:
                if (backup / 'manifest.json').exists():
                    restore_assets(paths.webroot, backup)
                if switched:
                    bridge.point_current(current, old)
                    for name, content in saved.items():
                        if content is None:
                            Path(name).unlink(missing_ok=True)
                        else:
                            target = checked_path(Path(name))
                            temporary = target.with_name(target.name + '.tmp-' + uuid.uuid4().hex)
                            temporary.write_bytes(content)
                            os.replace(temporary, target)
                    run(['systemctl', '--user', 'daemon-reload'], check=True)
                    for service in ('hermes-mobile-api.service', 'hermes-mobile.service'):
                        run(['systemctl', '--user', 'restart', service], check=True)
                if switched:
                    native.verify(Path(baseline['root']), baseline=baseline)
                verify(old, True, **({'assets': backup / 'files'} if (backup / 'manifest.json').exists() else {}))
                if not switched:
                    # Public proof is outside the write transaction. Under the
                    # deployment lock, recheck its exact local asset preimage,
                    # bindings and live native boundary before reopening admission.
                    def check_abort(db):
                        if (not current.is_symlink() or current.resolve(strict=True) != old or any(
                                (Path(name).read_bytes() if checked_path(Path(name)).exists()
                                 else None) != content for name, content in saved.items())
                                or _assets(paths.webroot) != saved_assets):
                            raise RuntimeError('Pre-mutation baseline changed')
                        if [tuple(row) for row in db.execute(
                                'SELECT singleton, owner FROM deployment_gate')] != [(1, release_id)]:
                            raise RuntimeError('Pre-mutation gate ownership changed')
                    with closing(journal.connect()) as db, db:
                        db.execute('BEGIN IMMEDIATE')
                        check_abort(db)
                        # No restart: busy work/notifications are allowed, but
                        # identity, health, capabilities and auth must be unchanged.
                        native.verify_unchanged(Path(baseline['root']), baseline=baseline)
                        check_abort(db)
                        if callable(rollback_verify) and rollback_verify(old, baseline) is not True:
                            raise RuntimeError('Native notification rollback preservation was not verified')
                        check_abort(db)
                        changed = db.execute('DELETE FROM deployment_gate WHERE singleton=1 AND owner=?', (release_id,))
                        if changed.rowcount != 1:
                            raise RuntimeError('Owned pre-mutation gate was not cleared')
                else:
                    if callable(rollback_verify) and rollback_verify(old, baseline) is not True:
                        raise RuntimeError('Native notification rollback preservation was not verified')
                    journal.clear_deployment_gate(release_id)
            except Exception as rollback_error:
                report('rollback_failed', error=str(error), rollback_error=str(rollback_error))
                raise RuntimeError('Native rollback failed; admission gate remains closed') from rollback_error
            report('rolled_back', error=str(error))
            raise
        journal.clear_deployment_gate(release_id)
        report('succeeded')
        return stage



def require_native_quiescence(evidence):
    """Positive, typed known counters; plain health is never idle evidence."""
    try:
        counts = evidence['readiness']['checks']['background_queues']
        values = [counts[k] for k in ('active_api_runs', 'process_completions', 'active_delegations')]
        if counts['status'] != 'ok' or any(type(v) is not int or v < 0 for v in values):
            raise ValueError()
    except (KeyError, TypeError, ValueError):
        raise RuntimeError('Unknown native readiness counts') from None
    return all(v == 0 for v in values)


OPERATIONAL_UNSAFE_WORK = (
    'shutdown_agents', 'stopping_runs', 'cancellation_uncertain',
    'session_deletion_workers', 'notification_lifecycle_uncertain',
)


class NativeProbe:
    """Read-only private native boundary; fixed owner endpoint, no model calls."""
    def __init__(self, source, *, config=CONFIG, run=subprocess.run, legacy_notice_approval=None):
        from backend.native_api_service import _private_file
        self.source, self.config, self.run = source, _private_file(config), run
        self.config_bytes = self.config.read_bytes()
        settings = json.loads(self.config_bytes)
        if (settings.get('upstream_url') != 'http://127.0.0.1:18642'
                or 'hermes_home' in settings or 'port' in settings
                or not isinstance(settings.get('upstream_token'), str)
                or len(settings['upstream_token']) < 32):
            raise RuntimeError('Dedicated private default owner endpoint required')
        self.endpoint = settings['upstream_url']
        self.token = settings['upstream_token']
        self.pins = {}
        self.legacy_notice_approval = legacy_notice_approval

    def request(self, path, *, authenticated=True):
        from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler
        class NoRedirect(HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None
        headers = {'Authorization': 'Bearer ' + self.token} if authenticated else {}
        with build_opener(ProxyHandler({}), NoRedirect()).open(
                Request(self.endpoint + path, headers=headers), timeout=30) as response:
            return json.load(response)

    def attest(self, root, *, legacy=False):
        """OS/service manager trust; not a claim about in-memory Python bytes."""
        if self.config.read_bytes() != self.config_bytes:
            raise RuntimeError('Private native configuration changed')
        runtimes = installed_runtimes()
        entry = 'native_api_service.py' if legacy else 'native_controls_service.py'
        launcher = root / 'backend' / entry
        if legacy:
            if hashlib.sha256(launcher.read_bytes()).hexdigest() != LEGACY_LAUNCHER:
                raise RuntimeError('Unknown legacy launcher')
        else:
            from backend.model_controls import _runtime_root_allowed, _OWNER_RELEASES
            if root.parent != _OWNER_RELEASES or not _runtime_root_allowed(root):
                raise RuntimeError('Unknown immutable native release root')
            if required_runtime(attested_controls(root)) not in runtimes:
                raise RuntimeError('Native controls do not match the installed Hermes version')
        pid = self.run(['systemctl', '--user', 'show', 'hermes-mobile-api.service',
                        '--property=MainPID', '--value'], check=True, capture_output=True, text=True).stdout.strip()
        if not pid.isdigit() or int(pid) <= 0:
            raise RuntimeError('Unknown native PID')
        proc = PROC_ROOT / pid
        if (proc.stat().st_uid != os.getuid() or (proc / 'cwd').resolve() != root
                or (proc / 'cmdline').read_bytes().split(b'\0')[:-1] !=
                [NATIVE_PYTHON.encode(), str(launcher).encode()]):
            raise RuntimeError('Unknown native process binding')
        env = dict(item.split(b'=', 1) for item in (proc / 'environ').read_bytes().split(b'\0') if b'=' in item)
        if (env.get(b'HERMES_MOBILE_CONFIG') != str(self.config).encode()
                or env.get(b'HERMES_HOME') != b'/home/lindayi/.hermes'):
            raise RuntimeError('Unknown native owner/config binding')
        sockets = {os.readlink(p) for p in (proc / 'fd').iterdir()}
        listeners = []
        for table in ('tcp', 'tcp6'):
            for line in (PROC_ROOT / 'net' / table).read_text().splitlines()[1:]:
                fields = line.split()
                if fields[3] == '0A' and fields[1].endswith(':48D2'):
                    listeners.append((table, fields[1], 'socket:[' + fields[9] + ']' in sockets))
        if listeners != [('tcp', '0100007F:48D2', True)]:
            raise RuntimeError('Unknown/private native socket binding')
        return int(pid)

    @staticmethod
    def _start_ticks(pid):
        value = int((PROC_ROOT / str(pid) / 'stat').read_text().rsplit(')', 1)[1].split()[19])
        if value <= 0:
            raise RuntimeError('Unknown native process start identity')
        return value

    def _bridge_pid(self, root):
        pid = self.run(['systemctl', '--user', 'show', 'hermes-mobile.service',
                        '--property=MainPID', '--value'], check=True, capture_output=True,
                       text=True, timeout=10).stdout.strip()
        if (not pid.isdigit() or int(pid) <= 0 or (PROC_ROOT / pid).stat().st_uid != os.getuid()
                or (PROC_ROOT / pid / 'cwd').resolve() != Path(root)):
            raise RuntimeError('Unknown bridge ingress process binding')
        return int(pid)

    def _ready(self, health, *, baseline=None, journal=None, root=None):
        from .native_readiness import require_native_readiness, require_legacy_bootstrap, observe_process
        pid = health.get('pid')
        if baseline is None or not baseline['legacy']:
            if baseline is None and root is None:
                raise RuntimeError('Native readiness requires attested source root')
            hashes = attested_controls(Path(baseline['root']) if baseline is not None else root)
            if baseline is not None and hashes != baseline.get('source_hashes'):
                raise RuntimeError('Native baseline source identity changed')
            return require_native_readiness(health, expected_pid=pid,
                expected_start_ticks=self._start_ticks(pid),
                session_delete_version=int('backend/native_session_deletion.py' in hashes),
                notification_version=int('backend/native_notifications.py' in hashes))
        if journal is None:
            raise RuntimeError('Legacy bootstrap requires an owned admission gate')
        with closing(journal.connect()) as db:
            gates = db.execute('SELECT owner FROM deployment_gate').fetchall()
            nonterminal = db.execute("SELECT count(*) FROM runs WHERE status IS NULL OR status NOT IN ('completed','failed','cancelled')").fetchone()[0]
        if len(gates) != 1 or gates[0][0] != baseline['gate_owner']:
            raise RuntimeError('Legacy bootstrap gate ownership changed')
        peer = self._bridge_pid(baseline['bridge_root'])
        if peer != baseline['bridge_pid']:
            raise RuntimeError('Legacy bridge ingress PID changed')
        process = observe_process(pid, trusted_peer_pid=peer, allow_closed_tcp=True)
        accepted = None
        approval = getattr(self, 'legacy_notice_approval', None)
        if approval is not None:
            if approval['pid'] != pid or approval['start_ticks'] != baseline['start_ticks']:
                raise RuntimeError('Legacy restart approval process identity changed')
            accepted = approval['backlog']
        return require_legacy_bootstrap(health, expected_pid=baseline['pid'],
            expected_start_ticks=baseline['start_ticks'], exclusive_ingress=baseline['bootstrap'],
            gate_owner=gates[0][0], expected_gate_owner=baseline['gate_owner'],
            local_nonterminal_runs=nonterminal, required_statuses=[],
            implementation_attested=True, process=process, accepted_backlog=accepted)

    def capture(self, baseline, bootstrap):
        from urllib.error import HTTPError
        observed = self.run(['systemctl', '--user', 'show', 'hermes-mobile-api.service',
                             '--property=MainPID', '--value'], check=True, capture_output=True,
                            text=True, timeout=10).stdout.strip()
        if not observed.isdigit() or int(observed) <= 0:
            raise RuntimeError('Unknown native PID')
        root = (PROC_ROOT / observed / 'cwd').resolve(strict=True)
        command = (PROC_ROOT / observed / 'cmdline').read_bytes().split(b'\0')[:-1]
        legacy = command == [NATIVE_PYTHON.encode(),
                             str(self.source / 'backend/native_api_service.py').encode()]
        if legacy and not bootstrap:
            raise RuntimeError('Explicit --bootstrap-dedicated-native required')
        if legacy and hashlib.sha256((baseline / 'backend/native_api_service.py').read_bytes()).hexdigest() != LEGACY_LAUNCHER:
            raise RuntimeError('Unknown immutable legacy launcher baseline')
        pid = self.attest(root, legacy=legacy)
        if pid != int(observed):
            raise RuntimeError('Native PID changed during capture')
        started = self._start_ticks(pid)
        source_hashes = ({'backend/native_api_service.py': LEGACY_LAUNCHER} if legacy
                         else attested_controls(root))
        try:
            self.request('/health/detailed', authenticated=False)
        except HTTPError as error:
            if error.code != 401:
                raise RuntimeError('Native anonymous boundary failed') from error
        else:
            raise RuntimeError('Native endpoint must reject anonymous requests')
        health = self.request('/health/detailed')
        require_native_quiescence(health)  # Busy is allowed until the gate/drain.
        if health.get('pid') != pid:
            raise RuntimeError('Native health PID mismatch')
        caps = self.request('/v1/capabilities')
        if not isinstance(caps, dict) or (legacy and any(
                name in caps for name in ('mobile_run_controls', 'mobile_photos'))):
            raise RuntimeError('Unknown legacy capabilities')
        if not legacy:
            require_controls_capabilities(caps,
                session_delete_version=int('backend/native_session_deletion.py' in source_hashes),
                notification_version=int('backend/native_notifications.py' in source_hashes),
                clarification_version=_clarification_version(source_hashes),
                photo_version=_photo_version(source_hashes),
                model_controls_version=_model_controls_version(source_hashes))
        captured = dict(root=str(root), pid=pid, legacy=legacy, caps=caps, source_hashes=source_hashes,
                        start_ticks=started, bootstrap=bootstrap,
                        bridge_root=str(baseline), bridge_pid=self._bridge_pid(baseline))
        self.verify_unchanged(root, baseline=captured)
        return captured

    def idle(self, journal, baseline, *, required_ids=()):
        from urllib.parse import quote
        if not baseline['legacy']:
            self.verify_unchanged(Path(baseline['root']), baseline=baseline)
        pid = self.attest(Path(baseline['root']), legacy=baseline['legacy'])
        if pid != baseline['pid']:
            raise RuntimeError('Native PID changed during drain')
        evidence = self.request('/health/detailed')
        if evidence.get('pid') != pid:
            raise RuntimeError('Native health PID mismatch')
        idle = self._ready(evidence, baseline=baseline, journal=journal)
        # Historical terminal journal entries outlive native's bounded cache.
        # Only runs active at gate acquisition require a fresh terminal response.
        for run_id in required_ids:
            status = self.request('/v1/runs/' + quote(run_id, safe='')).get('status')
            if status not in TERMINAL | {
                    'queued', 'running', 'stopping', 'waiting_for_approval',
                    'waiting_for_clarification'}:
                raise RuntimeError('Unknown native journal run status')
            idle = status in TERMINAL and idle
        return idle

    @staticmethod
    def _require_operational_activity(health):
        work = health['native_maintenance']['work']
        notifications = health['native_maintenance']['notifications']
        if notifications['unpreserved'] != 0:
            raise RuntimeError('Native notifications are not fully preserved')
        if any(work[name] != 0 for name in OPERATIONAL_UNSAFE_WORK):
            raise RuntimeError('Native lifecycle is not safe for observation')

    def verify_operational(self, root):
        """Verify a healthy running release without requiring maintenance idle."""
        pid = self.attest(root)
        source_hashes = approved_controls(root)
        started = self._start_ticks(pid)
        health = self.request('/health/detailed')
        if (health.get('status') != 'ok' or type(health.get('pid')) is not int
                or health['pid'] != pid):
            raise RuntimeError('Native operational health or PID mismatch')
        self._ready(health, root=root)
        self._require_operational_activity(health)
        caps = self.request('/v1/capabilities')
        require_controls_capabilities(
            caps, session_delete_version=int('backend/native_session_deletion.py' in source_hashes),
            notification_version=int('backend/native_notifications.py' in source_hashes),
            clarification_version=_clarification_version(source_hashes),
            photo_version=_photo_version(source_hashes),
            model_controls_version=_model_controls_version(source_hashes))
        self.verify_unchanged(root, baseline=dict(
            root=str(root), legacy=False, caps=caps, source_hashes=source_hashes,
            pid=pid, start_ticks=started), operational=True)

    def verify_unchanged(self, root, *, baseline, operational=False):
        """Abort before restart: identity/health/auth, not a drain of live work."""
        from urllib.error import HTTPError
        pid = self.attest(root, legacy=baseline['legacy'])
        if not baseline['legacy']:
            if root != Path(baseline['root']):
                raise RuntimeError('Native baseline root changed')
            if 'start_ticks' not in baseline:
                raise RuntimeError('Missing native process start identity')
        def check_start():
            # Older fixtures/snapshots predate this field. New capture() always
            # includes it; a present but malformed identity is never ignored.
            if 'start_ticks' in baseline:
                expected = baseline['start_ticks']
                actual = self._start_ticks(pid)
                if (type(expected) is not int or expected <= 0
                        or type(actual) is not int or actual != expected):
                    raise RuntimeError('Unchanged native process start identity mismatch')
        check_start()
        health = self.request('/health/detailed')
        if (type(pid) is not int or type(baseline['pid']) is not int
                or pid != baseline['pid'] or type(health.get('pid')) is not int
                or health.get('pid') != pid):
            raise RuntimeError('Unchanged native PID mismatch')
        if not healthy(health, None if baseline['legacy'] else baseline.get('source_hashes')):
            raise RuntimeError('Unchanged native health is not healthy')
        require_native_quiescence(health)  # Validate typed known evidence, permit busy.
        caps = self.request('/v1/capabilities')
        if baseline['legacy'] and (not isinstance(caps, dict) or 'mobile_photos' in caps):
            raise RuntimeError('Unknown legacy capabilities')
        if not baseline['legacy']:
            self._ready(health, baseline=baseline)  # Validate schema/source, permit busy.
            source_hashes = baseline.get('source_hashes')
            if not isinstance(source_hashes, dict):
                raise RuntimeError('Missing native source-version baseline')
            require_controls_capabilities(
                caps,
                session_delete_version=int('backend/native_session_deletion.py' in source_hashes),
                notification_version=int('backend/native_notifications.py' in source_hashes),
                clarification_version=_clarification_version(source_hashes),
                photo_version=_photo_version(source_hashes),
                model_controls_version=_model_controls_version(source_hashes))
            if operational:
                self._require_operational_activity(health)
        if json.dumps(caps, sort_keys=True, allow_nan=False) != json.dumps(
                baseline['caps'], sort_keys=True, allow_nan=False):
            raise RuntimeError('Unchanged native capabilities differ')
        try:
            self.request('/health/detailed', authenticated=False)
        except HTTPError as error:
            if error.code != 401:
                raise RuntimeError('Native anonymous boundary failed') from error
        else:
            raise RuntimeError('Native endpoint must reject anonymous requests')
        check_start()

    def verify_initial(self, root):
        """Native startup before bridge activation: preservation, not web drain.

        The old bridge has no consumer. Requiring web_pending == 0 here would
        deadlock the upgrade. Neither this nor verify() authorizes publication
        of deletion: the owned deployment gate must remain held through the
        operator's post-bridge backlog/real-receipt verification.
        """
        return self.verify(root)

    def verify(self, root, *, baseline=None):
        legacy = baseline is not None and baseline['legacy']
        last = None
        for attempt in range(VERIFY_ATTEMPTS):
            try:
                pid = self.attest(root, legacy=legacy)
                if baseline is None:
                    source_hashes = approved_controls(root)
                started = self._start_ticks(pid)
                health = self.request('/health/detailed')
                if health.get('pid') != pid or (not legacy and not self._ready(health, baseline=baseline, root=root)):
                    raise RuntimeError('Native verification not idle or PID mismatch')
                if legacy:
                    # Restoring the old service is not another drain/restart.
                    self.verify_unchanged(root, baseline={**baseline, 'pid': pid,
                                                         'start_ticks': started})
                    counts = health['readiness']['checks']['background_queues']
                    if counts['active_api_runs'] or counts['active_delegations']:
                        raise RuntimeError('Restored legacy native has active work')
                caps = self.request('/v1/capabilities')
                if baseline is not None:
                    if not legacy:
                        source_hashes = baseline.get('source_hashes')
                        if not isinstance(source_hashes, dict):
                            raise RuntimeError('Missing native source-version baseline')
                        require_controls_capabilities(
                            caps,
                            session_delete_version=int(
                                'backend/native_session_deletion.py' in source_hashes),
                            notification_version=int(
                                'backend/native_notifications.py' in source_hashes),
                            clarification_version=_clarification_version(source_hashes),
                            photo_version=_photo_version(source_hashes),
                            model_controls_version=_model_controls_version(source_hashes))
                    if json.dumps(caps, sort_keys=True, allow_nan=False) != json.dumps(
                            baseline['caps'], sort_keys=True, allow_nan=False):
                        raise RuntimeError('Restored native capabilities differ')
                else:
                    require_controls_capabilities(caps,
                        session_delete_version=int('backend/native_session_deletion.py' in source_hashes),
                        notification_version=int('backend/native_notifications.py' in source_hashes),
                        clarification_version=_clarification_version(source_hashes),
                        photo_version=_photo_version(source_hashes),
                        model_controls_version=_model_controls_version(source_hashes))
                if not legacy:
                    expected = baseline if baseline is not None else dict(
                        root=str(root), legacy=False, caps=caps, source_hashes=APPROVED_CONTROL_HASHES)
                    self.verify_unchanged(root, baseline={**expected, 'pid': pid, 'start_ticks': started})
                return
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                last = error
                if attempt < VERIFY_ATTEMPTS - 1:
                    time.sleep(1)
        raise RuntimeError('Native verification failed') from last


def main(argv=None, *, paths=None, run=subprocess.run):
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument('--schedule', action='store_true')
    modes.add_argument('--worker', action='store_true')
    validation = parser.add_mutually_exclusive_group(required=True)
    validation.add_argument('--hosted-run-id', type=int, action='append',
                            help='Verify and deploy the exact current-main hosted release bundle')
    validation.add_argument('--local-full-checks', action='store_true',
                            help='Explicit diagnostic mode: rebuild assets and run the complete local suite')
    parser.add_argument('--expected-source-sha', action='append',
                        help='Worker-only source SHA captured by the scheduler')
    parser.add_argument('--bootstrap-dedicated-native', action='store_true',
                        help='Authorized exclusive-bridge-ingress maintenance bootstrap')
    parser.add_argument('--legacy-restart-approval', type=Path,
                        help='Private PID/count/backup-bound explicit notice-loss approval')
    args = parser.parse_args(argv)
    if args.hosted_run_id is not None:
        if len(args.hosted_run_id) != 1 or args.hosted_run_id[0] <= 0:
            parser.error('--hosted-run-id must be supplied once as a positive integer')
        args.hosted_run_id = args.hosted_run_id[0]
    if args.expected_source_sha is not None:
        if len(args.expected_source_sha) != 1 or not _full_sha(args.expected_source_sha[0]):
            parser.error('--expected-source-sha must be supplied once as a full lowercase Git SHA')
        args.expected_source_sha = args.expected_source_sha[0]
    if args.schedule and args.expected_source_sha is not None:
        parser.error('--expected-source-sha is captured by --schedule, not supplied')
    if args.worker and args.hosted_run_id is not None and args.expected_source_sha is None:
        parser.error('Hosted workers require the source SHA captured by --schedule')
    if args.legacy_restart_approval and not args.bootstrap_dedicated_native:
        parser.error('Legacy notice-loss approval requires explicit bootstrap')
    paths = paths or bridge.Paths()
    if os.geteuid() == 0:
        raise RuntimeError('Run as application owner, never root')
    if args.schedule:
        from .git_source import preflight
        expected_source_sha = preflight(paths, service_run=run)
        if args.hosted_run_id is not None and not _full_sha(expected_source_sha):
            raise RuntimeError('Hosted scheduling requires a verified full source SHA')
        from .assets import checked_path
        checked_path(paths.state)
        paths.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        paths.state.chmod(0o700)
        unit = 'hermes-native-controls-' + uuid.uuid4().hex
        expected = paths.state / (unit + '-expected.json')
        names = (*bridge.SOURCE_TREES, *bridge.SOURCE_FILES)
        bridge.atomic_write(expected, json.dumps(bridge.fingerprints(paths.source, names)))
        since = str(time.time_ns())
        common = ['systemd-run', '--user', '--collect', '--property=NoNewPrivileges=yes',
                  '--property=UMask=0077', '--property=WorkingDirectory=' + str(paths.source)]
        python = str(paths.source / '.venv/bin/python')
        # Durable observer exists before the worker can change admission.
        run([*common, '--unit=' + unit + '-observer', '--property=RuntimeMaxSec=5700',
             python, '-m', 'deploy.observe_release', '--since-ns', since,
             '--expected', str(expected), '--unit', unit, '--timeout', '5640', '--watch-worker', '--native', '--notify-owner'], check=True)
        run([*common, '--unit=' + unit, '--on-active=5s', '--property=RuntimeMaxSec=5400',
             python, '-m', 'deploy.native_controls_release', '--worker',
             *(('--hosted-run-id', str(args.hosted_run_id)) if args.hosted_run_id is not None
               else ('--local-full-checks',)),
             *(('--expected-source-sha', expected_source_sha)
               if _full_sha(expected_source_sha) else ()),
             *(['--bootstrap-dedicated-native'] if args.bootstrap_dedicated_native else []),
             *(['--legacy-restart-approval', str(args.legacy_restart_approval)] if args.legacy_restart_approval else [])], check=True)
        print('Scheduled ' + unit + '; journalctl --user -f -u ' + unit + '.service; observer: ' + unit + '-observer')
        return 0
    if not os.environ.get('INVOCATION_ID'):
        raise RuntimeError('Worker requires a separate systemd invocation')
    from .native_readiness import load_legacy_notice_approval
    approval = load_legacy_notice_approval(args.legacy_restart_approval) if args.legacy_restart_approval else None
    native = NativeProbe(paths.source, run=run, legacy_notice_approval=approval)
    from backend.native_api_service import OWNER_HOME
    from .native_notification_release import NativeNotificationCallbacks
    # The private scratch proof lives exactly as long as this deploy, including
    # its rollback verification, and is deleted on every exit path.
    with NativeNotificationCallbacks(paths, native, home=OWNER_HOME) as notifications:
        deploy(paths, checks=lambda stage: bridge.run_checks(paths, stage, run=run),
               verify=lambda stage, backend, **kw: bridge.verify_release(paths, stage, backend, run=run, **kw),
               native=native, run=run, bootstrap_dedicated_native=args.bootstrap_dedicated_native,
               handoff=notifications, probe=notifications.probe,
               rollback_verify=notifications.verify_rollback,
               hosted_run_id=args.hosted_run_id, local_full_checks=args.local_full_checks,
               expected_source_sha=args.expected_source_sha)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
