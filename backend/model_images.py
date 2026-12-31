"""Images a model names in its own public messages, read for that chat's user.

The path comes from the model, and a model can be talked into naming a private
file. So a path is only a request: the places below decide what is readable, no
part of it may be a link, and the bytes that were checked are the bytes sent.
"""
import io
import os
from pathlib import Path, PurePosixPath
import re
import stat

from PIL import Image

from .attachments import MAX_IMAGE_PIXELS

MAX_MODEL_IMAGE_BYTES = 10 * 1024 * 1024
MAX_IMAGES_PER_MESSAGE = 200

# Keep these in step with frontend/model-images.mjs. Both sides number the
# different paths of one text, and tests/fixtures/media_references.json holds
# the shared cases. A path with spaces needs quotes or a known file ending.
_ENDINGS = ('png jpg jpeg gif webp svg bmp tif tiff heic avif pdf txt md csv tsv json xml yaml yml html htm doc docx '
            'xls xlsx ppt pptx zip gz mp3 wav ogg opus m4a flac mp4 mov webm mkv avi')
_KNOWN = '|'.join(_ENDINGS.split() + _ENDINGS.upper().split())
_SPACE = r' \t\r\n\f\v\u00a0\u3000'
MEDIA_REFERENCE = re.compile(
    r'MEDIA:[ \t]*(?:"(/[^"\r\n]+)"|' r"'(/[^'\r\n]+)'|" r'`(/[^`\r\n]+)`|'
    r'''(/(?:(?!MEDIA:|[ \t]+/)[^\r\n"'`<>|]){0,4095}?\.(?:''' + _KNOWN + r'''))(?:(?=MEDIA:)|(?![A-Za-z0-9/-]|[._]+[A-Za-z0-9/-]))|'''
    r'''(/(?:(?!MEDIA:)[^"'`<>|''' + _SPACE + r'''])*(?!MEDIA:)[^"'`<>|.,;:!?)\]}*_''' + _SPACE + r''']))''')

# Where Hermes keeps files it made or fetched, below one profile's own home.
_MEDIA_FOLDERS = ('cache/images', 'cache/screenshots', 'cache/documents', 'cache/generated', 'cache/scratch',
                  'image_cache', 'document_cache', 'browser_screenshots')
_SYSTEM = frozenset(('bin boot dev etc lib lib32 lib64 libx32 lost+found proc root run sbin snap sys usr var').split())
_PRIVATE_NAMES = frozenset(('credentials', 'secrets', 'passwords', 'keychains', 'keyrings'))
_PRIVATE_FILE = re.compile(r'\.(?:db3?|sqlite3?|kdbx?|pem|key|p12|pfx)(?:-(?:wal|shm|journal))?\Z', re.I)
_FORMATS = ((b'\x89PNG\r\n\x1a\n', 'image/png'), (b'\xff\xd8\xff', 'image/jpeg'),
            (b'GIF87a', 'image/gif'), (b'GIF89a', 'image/gif'))


class ImageUnavailable(Exception):
    """One answer for missing and refused files, so a reply cannot probe the disk."""

    def __init__(self):
        super().__init__('Image not available.')


def image_paths(text):
    """The different paths a text names, in order. Their positions are the image numbers."""
    return list(dict.fromkeys(next(filter(None, match.groups()))
                              for match in MEDIA_REFERENCE.finditer(text)))[:MAX_IMAGES_PER_MESSAGE]


def _readable_place(path, profile, homes, account_home, private_roots):
    parts = path.split('/')
    if (not path.startswith('/') or len(path) > 4096 or len(parts) < 3
            or any(part in ('', '.', '..') or len(part) > 255 for part in parts[1:])
            or any(ord(character) < 32 or ord(character) == 127 for character in path)):
        return False
    target = PurePosixPath(path)

    def open_below(root):
        # Folders and files below an allowed place still may not be hidden or private.
        if not target.is_relative_to(root) or target == PurePosixPath(root):
            return False
        below = target.relative_to(root).parts
        return not (any(part.startswith('.') or part.lower() in _PRIVATE_NAMES for part in below)
                    or _PRIVATE_FILE.search(below[-1]))

    if profile not in homes:
        return False
    # Private places come first: no allowance below may reach into one. A home
    # inside this profile's own home belongs to the other profile.
    own, others = Path(homes[profile]), [Path(home) for name, home in homes.items() if name != profile]
    if any(target.is_relative_to(root) for root in (*private_roots, *(home for home in others if own in home.parents))):
        return False
    if any(open_below(own / folder) for folder in _MEDIA_FOLDERS):
        return True
    # Profiles are not a file sandbox. Only the owner may see the owner's files.
    if profile != 'default' or parts[1] in _SYSTEM:
        return False
    if any(target.is_relative_to(home) for home in (own, *others)):
        return False
    account_home = Path(account_home)
    return (len(account_home.parts) > 2 and open_below(account_home)) or open_below('/tmp')


def _open_without_links(path):
    """Open each part from its already open parent, so no part can be a link."""
    folder = getattr(os, 'O_PATH', os.O_RDONLY) | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    parts = path.split('/')[1:]
    parent = os.open('/', folder)
    try:
        for part in parts[:-1]:
            child = os.open(part, folder, dir_fd=parent)
            os.close(parent)
            parent = child
        # Nonblocking, so a pipe cannot hold the reader before it is refused.
        return os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC,
                       dir_fd=parent)
    finally:
        os.close(parent)


def _state(descriptor):
    info = os.fstat(descriptor)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= MAX_MODEL_IMAGE_BYTES:
        raise ImageUnavailable
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _content_type(value):
    kind = next((kind for start, kind in _FORMATS if value.startswith(start)), None)
    if kind is None and value[:4] == b'RIFF' and value[8:12] == b'WEBP':
        kind = 'image/webp'
    if kind is None:
        raise ImageUnavailable
    # Only the header is parsed here. The browser decodes the picture.
    with Image.open(io.BytesIO(value), formats=('PNG', 'JPEG', 'GIF', 'WEBP')) as image:
        if not 0 < image.width * image.height <= MAX_IMAGE_PIXELS:
            raise ImageUnavailable
    return kind


def read_model_image(path, *, profile, homes, account_home, private_roots=()):
    """Return the checked bytes and their type, or raise ImageUnavailable."""
    if not _readable_place(path, profile, homes, account_home, private_roots):
        raise ImageUnavailable
    descriptor = None
    try:
        descriptor = _open_without_links(path)
        # Everything from here on looks at the open file, never at its name.
        state = _state(descriptor)
        size, value = state[2], bytearray()
        while len(value) <= size:
            chunk = os.read(descriptor, min(1 << 20, size + 1 - len(value)))
            if not chunk:
                break
            value += chunk
        if len(value) != size or _state(descriptor) != state:
            raise ImageUnavailable
        value = bytes(value)
        return value, _content_type(value)
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        raise ImageUnavailable from None
    finally:
        if descriptor is not None:
            os.close(descriptor)


def message_text(catalog, journal, user, session_id, reference):
    """The text of one public assistant message in this user's own session."""
    run = re.fullmatch(r'journal:([A-Za-z0-9_-]{1,64}):assistant', reference)
    if run:
        text = journal.session_output(user['id'], user['profile'], session_id, run[1])
    elif re.fullmatch(r'[1-9][0-9]{0,17}', reference):
        text = catalog.assistant_text(user['profile'], session_id, int(reference))
    else:
        text = None
    if not isinstance(text, str):
        raise ImageUnavailable
    return text


def model_image(catalog, journal, user, session_id, reference, index, *, account_home, private_roots=()):
    paths = image_paths(message_text(catalog, journal, user, session_id, reference))
    if not 0 <= index < len(paths):
        raise ImageUnavailable
    return read_model_image(paths[index], profile=user['profile'], homes=catalog.profiles,
                            account_home=account_home, private_roots=private_roots)
