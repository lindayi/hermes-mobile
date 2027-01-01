"""The real app behind a line of JSON for each request. Synthetic Hermes, temporary state."""
import base64
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import time

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parents[2])]

from test_auth import BASE
from test_file_attachments import Native, PHOTOS
from test_photo_attachments import photo_client


def save(native, database, number):
    """Save the message of a run as Hermes does, with its answer."""
    content = native.runs[number]['input']
    if not isinstance(content, str):
        parts = content[0]['content']
        content = parts[0]['text'] + '\n[screenshot]' * (len(parts) - 1)
    with closing(sqlite3.connect(database)) as db, db:
        db.executemany('INSERT INTO messages(session_id,role,content,timestamp) VALUES(?,?,?,?)', [
            ('wa-1', 'user', content, time.time()), ('wa-1', 'assistant', 'Synthetic answer', time.time())])
    return content


def main():
    native = Native(photos=PHOTOS)
    with tempfile.TemporaryDirectory(prefix='file-browser-') as temporary:
        with photo_client(Path(temporary), gateway_client=native.gateway) as (app, client):
            database = app.state.catalog.profiles['default'] / 'state.db'
            with closing(sqlite3.connect(database)) as db, db:
                db.execute("UPDATE sessions SET title='File fixture' WHERE id='wa-1'")
                db.execute("DELETE FROM messages WHERE session_id='wa-1'")
            print(json.dumps({'ready': True}), flush=True)
            for line in sys.stdin:
                request = json.loads(line)
                if 'save' in request:
                    print(json.dumps({'content': save(native, database, request['save'])}), flush=True)
                    continue
                if 'expire' in request:
                    with app.state.attachments.connection() as db:
                        db.execute('UPDATE attachments SET expires_at=0')
                        db.commit()
                    print('{}', flush=True)
                    continue
                response = client.request(request['method'], BASE + request['path'], headers=request['headers'],
                                          content=base64.b64decode(request['raw']))
                print(json.dumps({'status': response.status_code, 'headers': dict(response.headers),
                                  'raw': base64.b64encode(response.content).decode()}), flush=True)


if __name__ == '__main__':
    main()
