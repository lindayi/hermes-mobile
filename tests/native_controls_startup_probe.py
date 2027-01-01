"""Isolated real native HTTP startup; no agent/model construction or user state."""
import asyncio
import json
import os
from pathlib import Path
import signal
import socket
import sys
import tempfile

root=Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix='hermes-native-startup-') as d:
    home=Path(d)
    # Establish the isolated home before importing any installed native modules.
    os.environ.clear()
    os.environ.update(HOME=d,HERMES_HOME=d,PATH='/usr/local/bin:/usr/bin:/bin',LANG='C.UTF-8')
    sys.path.insert(0,str(root))
    from backend import native_controls_service as service
    service.OWNER_HOME=home
    # Manual mode, so no model reviews the command. Without a person to ask, it would just be approved.
    (home/'config.yaml').write_text('approvals:\n  mode: manual\n  unattended_mode: approve\n  timeout: 30\n')
    key='isolated-native-http-key'
    config=home/'config.json';config.write_text(json.dumps({'upstream_token':key,'state_dir':str(home/'app-state')}));config.chmod(0o600)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
    service.listener_settings=lambda _:dict(host='127.0.0.1',port=port,key=key)
    # The gateway owns this file; the listener shares only its home.
    status=home/'gateway_state.json'
    status.write_text(json.dumps({'pid':1,'gateway_state':'running','platforms':{'whatsapp':{'state':'connected'}}}))
    gateway_status=status.read_bytes()
    sys.path.insert(0,'/usr/local/lib/hermes-agent')
    from gateway.platforms.api_server import APIServerAdapter
    original=APIServerAdapter.connect
    async def check():
        ready=asyncio.Event(); holder={}
        async def connected(self):
            result=await original(self)
            if result:holder['adapter']=self;ready.set()
            return result
        APIServerAdapter.connect=connected
        task=asyncio.create_task(service.serve(config))
        try:
            await asyncio.wait_for(ready.wait(),15)
            import aiohttp
            async with aiohttp.ClientSession() as client:
                url=f'http://127.0.0.1:{port}'
                async with client.get(url+'/v1/capabilities') as response:
                    assert response.status==401
                headers={'Authorization':'Bearer '+key}
                async with client.get(url+'/v1/capabilities',headers=headers) as response:
                    assert response.status==200
                    data=await response.json()
                    assert data['mobile_run_controls']==dict(version=1,steering=True,live_commentary=True,
                                                             clarifications=True)
                    assert data['mobile_native_maintenance']==dict(version=1,scope='dedicated-listener',atomic_drain=False)
                async with client.get(url+'/health/detailed',headers=headers) as response:
                    data=await response.json()
                    assert data['native_maintenance']['status']=='ok', data.get('native_maintenance')
                    assert not any(data['native_maintenance']['work'].values())
                    assert (data['gateway_state'],data['platforms']['whatsapp']['state'],
                            data['platforms']['api_server']['state'])==('running','connected','connected')
                from types import SimpleNamespace
                from tools import approval
                adapter=holder['adapter'];adapter._set_run_status('fixture-approval','waiting_for_approval')
                # v1.0.8 refuses ownerless run state (#93689): stamp the fixture with this key's scope.
                from aiohttp.test_utils import make_mocked_request
                adapter._run_owners['fixture-approval']=adapter._run_idempotency_scope(make_mocked_request('GET','/',headers=headers))
                adapter._run_approval_sessions['fixture-approval']='isolated-approval-session'
                with approval._lock:
                    approval._gateway_queues['isolated-approval-session']=[SimpleNamespace(data={'request_id':'approval-key','command':'PRIVATE SYNTHETIC SENTINEL'})]
                async with client.get(url+'/v1/runs/fixture-approval',headers=headers) as response:
                    data=await response.json()
                    assert data.get('pending_approvals')==[{'run_id':'fixture-approval','request_id':'approval-key'}]
                    assert 'PRIVATE SYNTHETIC SENTINEL' not in json.dumps(data)
                with approval._lock:
                    approval._gateway_queues.pop('isolated-approval-session')
                async with client.get(url+'/v1/runs/fixture-approval',headers=headers) as response:
                    assert (await response.json())['pending_approvals']==[]
                async with client.post(url+'/v1/runs/missing/steer',headers=headers,json={'input':'fixture','idempotency_key':'fixture-key'}) as response:
                    assert response.status==404
                captured={}
                class CapturingAgent:
                    def run_conversation(self, user_message, conversation_history, task_id):
                        captured.update(user_message=user_message,history=conversation_history)
                        return {'final_response':'synthetic-no-model'}
                adapter=holder['adapter']
                adapter._create_agent=lambda **kwargs: CapturingAgent()
                adapter._max_concurrent_runs=1
                import base64
                import io
                import random
                from PIL import Image
                image_bytes = io.BytesIO()
                pixels = random.Random(85).randbytes(800 * 800 * 3)
                Image.frombytes('RGB', (800, 800), pixels).save(image_bytes, format='PNG')
                normalized_bytes = image_bytes.getvalue()
                assert len(normalized_bytes) <= 2 * 1024 * 1024
                encoded_image=base64.b64encode(normalized_bytes).decode()
                image_part={'type':'image_url','image_url':{
                    'url':'data:image/png;base64,'+encoded_image}}
                payload={
                    'session_id':'photo-native-synthetic',
                    'input':[{'role':'user','content':[
                        {'type':'text','text':'Inspect four synthetic photos.'},
                        image_part,image_part,image_part,image_part,
                    ]}],
                    'conversation_history':[],
                    'mobile_attachment_ids':[f'{index:032x}' for index in range(4)],
                }
                assert base64.b64decode(encoded_image)==normalized_bytes
                request_size=len(json.dumps(payload).encode())
                from backend.native_run_controls import PHOTO_REQUEST_BYTES
                assert 10_000_000<request_size<PHOTO_REQUEST_BYTES
                async with client.post(url+'/v1/runs',headers=headers,json=payload) as response:
                    assert response.status==202
                    run_id=(await response.json())['run_id']
                for _ in range(100):
                    if captured:
                        break
                    await asyncio.sleep(.05)
                assert captured['user_message'][1]['image_url']['url']==image_part['image_url']['url']
                assert len(captured['user_message'])==5
                for _ in range(100):
                    async with client.get(url+'/v1/runs/'+run_id,headers=headers) as response:
                        terminal = await response.json()
                    if terminal.get('status') == 'completed':
                        break
                    await asyncio.sleep(.05)
                assert terminal['status'] == 'completed'
                assert adapter._pending_agent_requests == 0
                assert adapter.active_agent_work_count() == 0
                invalid = dict(payload, mobile_attachment_ids=payload['mobile_attachment_ids'][:3])
                captured.clear()
                async with client.post(url+'/v1/runs',headers=headers,json=invalid) as response:
                    assert response.status==413
                assert not captured
                async with client.post(url+'/v1/runs',json={'input': 'Synthetic anonymous request'}) as response:
                    assert response.status==401
                assert not captured
                # A risky command must wait for the person in the chat. Only the decision is made, nothing runs.
                decision={}
                class RiskyAgent:
                    def run_conversation(self, user_message, conversation_history, task_id):
                        from approval.gate import check_all_command_guards
                        decision.update(check_all_command_guards('rm -rf '+str(home/'synthetic-folder'),'local'))
                        return {'final_response':'synthetic-no-model'}
                adapter._create_agent=lambda **kwargs: RiskyAgent()
                async with client.post(url+'/v1/runs',headers=headers,json={'session_id':'approval-native-synthetic','input':'Synthetic'}) as response:
                    assert response.status==202
                    run_id=(await response.json())['run_id']
                async def run_state(*wanted):
                    for _ in range(100):
                        async with client.get(url+'/v1/runs/'+run_id,headers=headers) as response:
                            state=await response.json()
                        if state.get('status') in wanted:
                            return state
                        await asyncio.sleep(.05)
                    return state
                state=await run_state('waiting_for_approval','completed','failed')
                assert state['status']=='waiting_for_approval', ('not asked', state['status'], decision.get('approved'))
                assert not decision
                request_id=state['pending_approvals'][0]['request_id']
                # The event that the app turns into the approval box.
                async with client.get(url+f'/v1/runs/{run_id}/events',headers=headers) as response:
                    assert response.status==200
                    async for line in response.content:
                        if line.startswith(b'data:') and json.loads(line[5:]).get('event')=='approval.request':
                            shown=json.loads(line[5:]);break
                assert (shown['run_id'],shown['request_id'])==(run_id,request_id)
                assert shown['command'].startswith('rm -rf ') and shown['description']
                assert {'once','deny'}<=set(shown['choices'])
                async with client.post(url+f'/v1/runs/{run_id}/approval',headers=headers,json={'request_id':request_id,'choice':'deny'}) as response:
                    assert response.status==200
                assert (await run_state('completed','failed'))['status']=='completed'
                assert decision['approved'] is False
            os.kill(os.getpid(),signal.SIGTERM)
            await asyncio.wait_for(task,10)
            assert status.read_bytes()==gateway_status
            print(json.dumps({'native_http_startup':True,'anonymous_denied':True,'versioned_controls':True,'missing_run_rejected':True,'models_invoked':0}))
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task,return_exceptions=True)
            APIServerAdapter.connect=original
    asyncio.run(check())
