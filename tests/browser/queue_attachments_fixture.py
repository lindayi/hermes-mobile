"""The real app with its real queue behind a line of JSON for each request.

Hermes is synthetic: a run stays open until the test ends it, as in a real chat.
"""
import asyncio
import base64
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import tempfile

import httpx

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parents[2])]

from browser.file_composer_fixture import save
from test_auth import BASE
from test_file_attachments import Native, PHOTOS
from test_photo_attachments import photo_client


class HeldNative(Native):
    """Each run goes on until the test says that it has ended."""
    def __init__(self):
        super().__init__(photos=PHOTOS)
        self.ended = set()

    async def reply(self, request):
        if request.url.path.endswith('/events'):
            number = int(request.url.path.split('/')[-2].removeprefix('native-'))
            while number not in self.ended:
                await asyncio.sleep(.01)
        elif request.method == 'GET' and '/v1/runs/' in request.url.path:
            name = request.url.path.split('/')[-1]
            done = int(name.removeprefix('native-')) in self.ended
            return httpx.Response(200, json={'run_id': name, 'status': 'completed' if done else 'running',
                                             'output': 'Synthetic answer' if done else None})
        return await super().reply(request)


def main():
    native = HeldNative()
    with tempfile.TemporaryDirectory(prefix='queue-browser-') as temporary:
        with photo_client(Path(temporary), gateway_client=native.gateway) as (app, client):
            database = app.state.catalog.profiles['default'] / 'state.db'
            with closing(sqlite3.connect(database)) as db, db:
                db.execute("UPDATE sessions SET title='Queue fixture' WHERE id='wa-1'")
                db.execute("DELETE FROM messages WHERE session_id='wa-1'")
            print(json.dumps({'ready': True}), flush=True)
            for line in sys.stdin:
                request, answer = json.loads(line), {}
                if 'end' in request:
                    save(native, database, request['end'] - 1)
                    native.ended.add(request['end'])
                elif 'photos' in request:
                    native.photos = PHOTOS if request['photos'] else None
                elif 'sent' in request:     # What Hermes has received so far.
                    for run in native.runs:
                        parts = run['input'] if isinstance(run['input'], str) else run['input'][0]['content']
                        text = parts if isinstance(parts, str) else parts[0]['text']
                        answer.setdefault('runs', []).append(
                            dict(text=text, photos=0 if isinstance(parts, str) else len(parts) - 1))
                elif 'attachments' in request:
                    with app.state.attachments.connection() as db:
                        answer['attachments'] = [dict(row) for row in db.execute(
                            'SELECT kind,name,state FROM attachments ORDER BY created_at')]
                else:
                    response = client.request(request['method'], BASE + request['path'], headers=request['headers'],
                                              content=base64.b64decode(request['raw']))
                    answer = {'status': response.status_code, 'headers': dict(response.headers),
                              'raw': base64.b64encode(response.content).decode()}
                print(json.dumps(answer), flush=True)
            native.ended.update(range(1, 100))


if __name__ == '__main__':
    main()
