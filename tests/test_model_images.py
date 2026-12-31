"""Images named in a model's own messages. Synthetic files and chats only."""
from contextlib import closing
import io
import json
import logging
import os
from pathlib import Path
import sqlite3

from PIL import Image
import pytest

from backend.model_images import (MAX_MODEL_IMAGE_BYTES, ImageUnavailable, image_paths,
                                  read_model_image)
from test_auth import BASE
from test_photo_attachments import photo_client, png_fixture


def picture(kind='PNG', size=(8, 6)):
    output = io.BytesIO()
    Image.new('RGB', size, (30, 120, 200)).save(output, format=kind)
    return output.getvalue()


def say(home, text, *, session='wa-1', role='assistant', message_id=50):
    with closing(sqlite3.connect(home / 'state.db')) as db, db:
        db.execute('INSERT INTO messages(id,session_id,role,content,timestamp) VALUES(?,?,?,?,?)',
                   (message_id, session, role, text, 60))
    return message_id


def url(message, index=0, session='wa-1'):
    return f'{BASE}/sessions/{session}/messages/{message}/images/{index}'


def make(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(value)
    return path


def test_references_match_the_shared_fixture():
    cases = json.loads((Path(__file__).parent / 'fixtures/media_references.json').read_text())
    assert [image_paths(case['text']) for case in cases] == [case['paths'] for case in cases]


def test_hostile_text_is_read_in_linear_time():
    import time
    started = time.monotonic()
    assert len(image_paths(' '.join(f'MEDIA:/tmp/{number}' for number in range(20_000)))) == 200
    for text in ('MEDIA:/' * 100_000, 'MEDIA:/a ' + 'b ' * 300_000, 'MEDIA:/' + '.' * 300_000, 'MEDIA:"/' * 100_000):
        assert len(image_paths(text)) <= 1
    assert time.monotonic() - started < 5


def test_a_long_run_of_spaces_is_read_once():
    import time
    started = time.monotonic()
    assert image_paths('MEDIA:/a' + ' ' * 1_000_000) == ['/a']
    assert image_paths('MEDIA:/a' + ' \t' * 500_000 + '/b.png') == ['/a']
    assert time.monotonic() - started < 1


@pytest.mark.parametrize('kind,content_type', [('PNG', 'image/png'), ('JPEG', 'image/jpeg'),
                                              ('GIF', 'image/gif'), ('WEBP', 'image/webp')])
def test_route_serves_the_four_types_by_content(tmp_path, kind, content_type):
    with photo_client(tmp_path) as (_, client):
        home = tmp_path / 'native'
        # The name is wrong on purpose. Only the content decides the type.
        image = make(home / 'cache/images/chart.txt', picture(kind))
        response = client.get(url(say(home, f'Here: MEDIA:{image}')))
        assert response.status_code == 200
        assert response.content == image.read_bytes()
        assert response.headers['content-type'] == content_type
        assert response.headers['x-content-type-options'] == 'nosniff'
        assert response.headers['cache-control'] == 'no-store'


def test_route_needs_the_path_in_that_public_assistant_message(tmp_path):
    with photo_client(tmp_path) as (_, client):
        home = tmp_path / 'native'
        first, second = (make(home / f'cache/images/{name}.png', picture(size=size))
                         for name, size in (('one', (4, 4)), ('two', (5, 5))))
        say(home, f'MEDIA:{first} and MEDIA:{second} and MEDIA:{first}')
        say(home, f'Show me MEDIA:{first}', role='user', message_id=51)
        say(home, f'MEDIA:{first}', role='tool', message_id=52)
        say(home, 'No image here', message_id=53)
        assert client.get(url(50, 0)).content == first.read_bytes()
        assert client.get(url(50, 1)).content == second.read_bytes()
        for path in (url(50, 2), url(50, -1), url(51), url(52), url(53), url(999), url(50, session='cli-1'),
                     url('journal:missing:assistant'), url('50 OR 1=1'), url(50, session='nope')):
            response = client.get(path)
            assert response.status_code in (404, 422), path
            assert str(tmp_path) not in response.text


def test_run_output_is_served_to_its_owner_only(tmp_path):
    with photo_client(tmp_path) as (app, client):
        image = make(tmp_path / 'native/cache/images/live.png', picture())
        journal, user = app.state.journal, client.get(BASE + '/auth/me').json()['user']
        run, _ = journal.submit(user['id'], 'default', 'wa-1', 'Draw', 'key-1')
        other, _ = journal.submit('someone-else', 'default', 'cli-1', 'Draw', 'key-2')
        with closing(journal.connect()) as db, db:
            db.execute("UPDATE runs SET status='completed',output=?", (f'MEDIA:{image}',))
        assert client.get(url(f"journal:{run['id']}:assistant")).content == image.read_bytes()
        assert client.get(url(f"journal:{run['id']}:assistant", session='cli-1')).status_code == 404
        assert client.get(url(f"journal:{other['id']}:assistant", session='cli-1')).status_code == 404
        assert client.get(url(f"journal:{run['id']}:user")).status_code == 404


def test_route_needs_sign_in_and_a_session_that_was_not_deleted(tmp_path):
    with photo_client(tmp_path) as (app, client):
        home = tmp_path / 'native'
        message = say(home, f"MEDIA:{make(home / 'cache/images/a.png', picture())}")
        user = client.get(BASE + '/auth/me').json()['user']
        app.state.journal.claim_deletion(user['id'], 'default', 'wa-1')
        assert client.get(url(message)).status_code == 409
        client.cookies.clear()
        assert client.get(url(message)).status_code == 401


def test_deletion_that_starts_while_the_file_is_read_stops_the_reply(tmp_path, monkeypatch):
    from backend import model_images
    with photo_client(tmp_path) as (app, client):
        home = tmp_path / 'native'
        message = say(home, f"MEDIA:{make(home / 'cache/images/a.png', picture())}")
        user, original = client.get(BASE + '/auth/me').json()['user'], model_images.read_model_image

        def deleted_meanwhile(*args, **kwargs):
            value = original(*args, **kwargs)
            app.state.journal.claim_deletion(user['id'], 'default', 'wa-1')
            return value

        monkeypatch.setattr(model_images, 'read_model_image', deleted_meanwhile)
        assert client.get(url(message)).status_code == 409


def test_refused_and_missing_files_give_one_answer_without_the_path(tmp_path, caplog):
    caplog.set_level(logging.DEBUG)
    with photo_client(tmp_path) as (_, client):
        home = tmp_path / 'native'
        secret = make(home / 'auth.json', picture())
        text = '\n'.join(f'MEDIA:{path}' for path in (
            home / 'cache/images/missing.png', secret, '/etc/hostname',
            make(home / 'cache/images/words.png', b'not an image'),
            make(home / 'cache/images/drawing.png', b'<svg xmlns="http://www.w3.org/2000/svg"/>')))
        message = say(home, text)
        replies = [client.get(url(message, index)) for index in range(5)]
        assert {reply.status_code for reply in replies} == {404}
        assert len({reply.text for reply in replies}) == 1
        assert str(home) not in replies[0].text
        assert not [record for record in caplog.records if 'cache/images' in record.getMessage()]


# The rules below are checked against the reader itself, with a synthetic home.

@pytest.fixture
def places(tmp_path):
    account = tmp_path / 'account'
    homes = {'default': account / '.hermes', 'member_a': account / '.hermes/profiles/member_a'}
    for home in homes.values():
        home.mkdir(parents=True)
    options = dict(homes=homes, account_home=account, private_roots=(account / 'app-state',))
    return account, homes, lambda path, profile='default': read_model_image(str(path), profile=profile, **options)


def refused(read, path, *args):
    with pytest.raises(ImageUnavailable) as caught:
        read(path, *args)
    assert not path or str(path) not in str(caught.value)


def test_owner_reads_media_folders_and_ordinary_folders(places):
    account, homes, read = places
    for path in ('.hermes/cache/images/a.png', '.hermes/cache/screenshots/a.png', '.hermes/cache/scratch/run/a.png',
                 '.hermes/image_cache/a.png', 'projects/report/chart.png', 'chart.png'):
        assert read(make(account / path, picture())) == (picture(), 'image/png')


@pytest.mark.parametrize('path', [
    '.ssh/a.png', '.config/app/a.png', '.aws/a.png', 'projects/.git/a.png', 'projects/.env',
    '.hermes/a.png', '.hermes/config.yaml', '.hermes/sessions/a.png', '.hermes/cache/a.png', '.hermes/cache/images/.hidden/a.png',
    '.hermes/profiles/member_a/cache/images/a.png', 'app-state/attachments/a.png',
    'credentials/a.png', 'Secrets/a.png', 'data/store.db', 'data/store.sqlite', 'data/store.db-wal', 'keys/id.pem'])
def test_private_places_are_refused_even_for_a_real_image(places, path):
    account, _, read = places
    refused(read, make(account / path, picture()))


@pytest.mark.parametrize('path', [
    '/etc/a.png', '/proc/self/environ', '/sys/a.png', '/dev/null', '/root/a.png', '/var/www/a.png', '/run/a.png',
    '/usr/share/a.png', '/boot/a.png', '/srv/a.png', '/home/someone-else/a.png', '/', '//etc/a.png', 'relative.png', '~/a.png', ''])
def test_system_and_foreign_places_are_refused(places, path):
    refused(places[2], path)


def test_member_reads_only_their_own_media_folders(places):
    account, homes, read = places
    own = make(homes['member_a'] / 'cache/images/a.png', picture())
    assert read(own, 'member_a')[1] == 'image/png'
    for path in (account / 'chart.png', homes['default'] / 'cache/images/a.png', homes['member_a'] / 'notes/a.png'):
        refused(read, make(path, picture()), 'member_a')
    refused(read, own, 'unknown')


def test_private_roots_win_over_a_media_folder_that_contains_them(tmp_path):
    home = tmp_path / 'account/.hermes'
    state = home / 'cache/images/state'
    options = dict(profile='default', homes={'default': home}, account_home=tmp_path / 'account', private_roots=(state,))
    upload = make(state / 'attachments/a.png', picture())
    refused(lambda path: read_model_image(path, **options), str(upload))
    beside = make(home / 'cache/images/a.png', picture())
    assert read_model_image(str(beside), **options)[1] == 'image/png'


@pytest.mark.parametrize('outer,inner', [('default', 'member_a'), ('member_a', 'default'), ('member_a', 'member_b')])
def test_a_home_nested_in_another_profiles_media_folder_stays_its_own(tmp_path, outer, inner):
    homes = {outer: tmp_path / 'account/home'}
    homes[inner] = homes[outer] / 'cache/images/nested'
    options = dict(homes=homes, account_home=tmp_path / 'account')
    for name in ('cache/images/a.png', 'a.png'):
        path = make(homes[inner] / name, picture())
        refused(lambda path: read_model_image(path, profile=outer, **options), str(path))
    own = make(homes[inner] / 'cache/images/a.png', picture())
    assert read_model_image(str(own), profile=inner, **options)[1] == 'image/png'
    beside = make(homes[outer] / 'cache/images/a.png', picture())
    assert read_model_image(str(beside), profile=outer, **options)[1] == 'image/png'


def test_path_must_be_exact(places):
    account, _, read = places
    make(account / 'pictures/a.png', picture())
    for path in ('pictures/../pictures/a.png', 'pictures/./a.png', 'pictures//a.png', 'pictures/a.png/', 'pictures/a.png\x00', 'pictures/' + 'x' * 5000):
        refused(read, f'{account}/{path}')


def test_links_are_refused_in_every_part_of_the_path(places):
    account, _, read = places
    real = make(account / 'pictures/a.png', picture())
    (account / 'pictures/link.png').symlink_to(real)
    (account / 'alias').symlink_to(account / 'pictures')
    make(account / 'deep/inner/a.png', picture())
    (account / 'deep/way').symlink_to(account / 'deep/inner')
    for path in ('pictures/link.png', 'alias/a.png', 'deep/way/a.png'):
        refused(read, account / path)
    assert read(real)[1] == 'image/png'
    os.link(real, account / 'pictures/second.png')
    refused(read, real)
    refused(read, account / 'pictures/second.png')


def test_only_regular_files_of_a_sane_size(places):
    account, _, read = places
    os.mkfifo(account / 'pipe.png')
    (account / 'folder.png').mkdir()
    make(account / 'empty.png', b'')
    make(account / 'huge.png', picture() + b'\0' * MAX_MODEL_IMAGE_BYTES)
    make(account / 'cut.png', picture()[:12])
    for name in ('pipe.png', 'folder.png', 'empty.png', 'huge.png', 'cut.png'):
        refused(read, account / name)


def test_too_many_pixels_are_refused(places):
    account, _, read = places
    refused(read, make(account / 'wide.png', _header_only(40_001, 1_000)))


def _header_only(width, height):
    import binascii
    import struct
    value = bytearray(png_fixture())
    value[16:24] = struct.pack('>2I', width, height)
    value[29:33] = struct.pack('>I', binascii.crc32(bytes(value[12:29])) & 0xffffffff)
    return bytes(value)


def test_a_file_swapped_after_it_was_opened_is_not_followed(places, monkeypatch):
    account, _, read = places
    target, secret = make(account / 'pictures/a.png', picture()), make(account / '.ssh/key.png', picture('GIF'))
    original, swapped = os.fstat, []

    def swap(descriptor):
        if not swapped:
            swapped.append(True)
            target.unlink()
            target.symlink_to(secret)
        return original(descriptor)

    monkeypatch.setattr(os, 'fstat', swap)
    refused(read, target)
    assert swapped


def test_a_file_that_changes_while_it_is_read_is_refused(places, monkeypatch):
    account, _, read = places
    target, original, changed = make(account / 'pictures/a.png', picture()), os.read, []

    def grow(descriptor, count):
        if not changed:
            changed.append(True)
            with target.open('ab') as stream:
                stream.write(b'more')
        return original(descriptor, count)

    monkeypatch.setattr(os, 'read', grow)
    refused(read, target)
    assert changed


def test_no_descriptor_is_left_open(places):
    account, _, read = places
    make(account / 'a.png', picture())
    make(account / 'bad.png', b'words')
    before = len(os.listdir('/proc/self/fd'))
    for _ in range(3):
        read(account / 'a.png')
        for path in ('bad.png', 'none.png', 'none/a.png'):
            refused(read, account / path)
    assert len(os.listdir('/proc/self/fd')) == before
