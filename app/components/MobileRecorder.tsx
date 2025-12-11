'use client';

import { useState, useRef, useCallback, useEffect } from 'react';

interface RecorderController {
  state: string;
  stream: MediaStream;
  stop: () => void;
}

interface RecorderState {
  isRecording: boolean;
  recorders: {
    screen?: RecorderController;
    mic_audio?: RecorderController;
  };
  websocket: WebSocket | null;
  recordingAssetId: number | null;
}

interface PendingBinary {
  partNumber: number;
  streamType: string;
  data: ArrayBuffer;
}

interface QueueItem {
  blob: Blob;
  streamType: string;
  partNumber: number;
}

export default function MobileRecorder() {
  const [websocketId, setWebsocketId] = useState('');
  const [websocketToken, setWebsocketToken] = useState('');
  const [interviewSessionId, setInterviewSessionId] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [format, setFormat] = useState<'mp4' | 'webm'>('webm');
  const [posthogSessionId, setPosthogSessionId] = useState<string>('');
  
  const [state, setState] = useState<RecorderState>({
    isRecording: false,
    recorders: {},
    websocket: null,
    recordingAssetId: null
  });

  const wsRef = useRef<WebSocket | null>(null);
  const assetIdRef = useRef<number | null>(null);
  const partNumberRef = useRef(0);
  const uploadQueue = useRef<QueueItem[]>([]);
  const isUploading = useRef(false);
  const pendingBinaryRef = useRef<PendingBinary | null>(null);
  const isRecordingRef = useRef(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const chunkIntervalMs = 15000;
  const [messages, setMessages] = useState<{text: string; sender: 'user' | 'bot'}[]>([]);
  const [inputMessage, setInputMessage] = useState('');
  const [timer, setTimer] = useState(0);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const activityLog = useRef<{timestamp: number; event: 'tab_hidden' | 'tab_visible'}[]>([]);

  useEffect(() => {
    return () => {
      isRecordingRef.current = false;
      if (wsRef.current) wsRef.current.close();
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, []);

  useEffect(() => {
    if (state.isRecording) {
      timerRef.current = setInterval(() => {
        setTimer(prev => prev + 1);
      }, 1000);
    } else {
      if (timerRef.current) clearInterval(timerRef.current);
      setTimer(0);
      setMessages([]);
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [state.isRecording]);

  const sendMessage = () => {
    if (!inputMessage.trim()) return;
    setMessages(prev => [...prev, { text: inputMessage, sender: 'user' }]);
    setInputMessage('');
    setTimeout(() => {
      setMessages(prev => [...prev, { text: 'hi', sender: 'bot' }]);
    }, 500);
  };

  const formatTime = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const trackPosthogEvent = (eventName: string, data?: any) => {
    if (!state.isRecording) return;
    if (typeof window !== 'undefined' && (window as any).posthog) {
      (window as any).posthog.capture(eventName, data);
    }
  };

  const calculateChecksum = async (arrayBuffer: ArrayBuffer): Promise<string> => {
    const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
    return Array.from(new Uint8Array(hashBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  };

  const sendBinaryData = useCallback((readyData: { part_number: number; stream_type: string } | undefined) => {
    if (!readyData || !pendingBinaryRef.current) return;
    
    if (pendingBinaryRef.current.partNumber === readyData.part_number &&
        pendingBinaryRef.current.streamType === readyData.stream_type) {
      console.log(`📤 Sending binary for ${readyData.stream_type} #${readyData.part_number}`);
      wsRef.current?.send(pendingBinaryRef.current.data);
      pendingBinaryRef.current = null;
    }
  }, []);

  const processUploadQueue = useCallback(async () => {
    if (isUploading.current || uploadQueue.current.length === 0) return;

    isUploading.current = true;
    const item = uploadQueue.current.shift()!;
    const { blob, streamType, partNumber } = item;

    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN || !assetIdRef.current) {
      console.log(`⚠️ Cannot upload ${streamType} #${partNumber} - connection issues`);
      isUploading.current = false;
      return;
    }

    console.log(`📦 Processing ${streamType} #${partNumber} (${blob.size} bytes)`);

    try {
      const arrayBuffer = await blob.arrayBuffer();
      const uint8Array = new Uint8Array(arrayBuffer);
      const checksum = await calculateChecksum(arrayBuffer);

      pendingBinaryRef.current = { partNumber, streamType, data: arrayBuffer };

      wsRef.current.send(JSON.stringify({
        event: 'upload_chunk_metadata',
        data: {
          asset_id: assetIdRef.current,
          part_number: partNumber,
          stream_type: streamType,
          checksum,
          start_timestamp: Date.now() / 1000,
          duration_seconds: chunkIntervalMs / 1000,
          data_size: uint8Array.byteLength
        }
      }));
    } catch (error) {
      console.error(`Error processing ${streamType} #${partNumber}:`, error);
      pendingBinaryRef.current = null;
      isUploading.current = false;
      processUploadQueue();
    }
  }, [chunkIntervalMs]);

  const uploadChunk = useCallback((blob: Blob, streamType: string) => {
    if (!assetIdRef.current) return;
    if (blob.size === 0) return;

    if (streamType === 'screen') {
      partNumberRef.current += 1;
    }
    
    uploadQueue.current.push({ blob, streamType, partNumber: partNumberRef.current });
    processUploadQueue();
  }, [processUploadQueue]);

  const connectWebSocket = useCallback(() => {
    const wsUrl = `${process.env.NEXT_PUBLIC_WEBSOCKET_DOMAIN}/ws/recording/${websocketId}`;
    const ws = new WebSocket(wsUrl);

    ws.onopen = () => {
      console.log('✅ WebSocket connected');
      ws.send(JSON.stringify({ event: 'authenticate', data: { token: websocketToken } }));
      trackPosthogEvent('websocket_connected');
    };

    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer || event.data instanceof Blob) return;

      try {
        const message = JSON.parse(event.data);
        
        if (message.event === 'authenticated') {
          console.log('✅ Authentication successful');
          trackPosthogEvent('websocket_authenticated');
        } else if (message.event === 'session_recording_initialized') {
          console.log('🎬 Recording initialized, Asset:', message.data?.recording_asset_id);
          const data = message.data || {};
          assetIdRef.current = data.recording_asset_id;
          partNumberRef.current = data.last_part_number || 0;
          setState(prev => ({ ...prev, recordingAssetId: data.recording_asset_id }));
          trackPosthogEvent('recording_initialized', { asset_id: data.recording_asset_id });
        } else if (message.event === 'ready_for_binary') {
          sendBinaryData(message.data);
        } else if (message.event === 'chunk_ack') {
          console.log(`✅ ACK: ${message.data?.stream_type} #${message.data?.part_number}`);
          isUploading.current = false;
          processUploadQueue();
        } else if (message.event === 'chunk_nack') {
          console.error(`❌ NACK: ${message.data?.stream_type} #${message.data?.part_number}`, message.data?.error);
          if (pendingBinaryRef.current && 
              pendingBinaryRef.current.partNumber === message.data?.part_number &&
              pendingBinaryRef.current.streamType === message.data?.stream_type) {
            pendingBinaryRef.current = null;
          }
          isUploading.current = false;
          processUploadQueue();
        } else if (message.event === 'upload_complete') {
          console.log('🎉 Upload completed:', message.data);
          trackPosthogEvent('upload_complete');
        }
      } catch (e) {
        console.error("Error handling WS message:", e);
      }
    };

    ws.onerror = (error) => {
      console.error('❌ WebSocket error:', error);
      isUploading.current = false;
      trackPosthogEvent('websocket_error');
    };

    ws.onclose = (event) => {
      console.log('🔌 WebSocket closed:', event.code);
      isUploading.current = false;
      trackPosthogEvent('websocket_closed');
    };

    wsRef.current = ws;
    setState(prev => ({ ...prev, websocket: ws }));
    return ws;
  }, [websocketId, websocketToken, processUploadQueue, sendBinaryData]);

  const setupRecorder = useCallback((streamType: string, stream: MediaStream, mimeType: string): RecorderController => {
    if (!MediaRecorder.isTypeSupported(mimeType)) {
      mimeType = streamType === 'screen' ? 'video/webm' : 'audio/webm';
    }

    let currentRecorder: MediaRecorder | null = null;
    let isActive = true;
    let intervalId: NodeJS.Timeout | null = null;

    const createNewRecorder = () => {
      if (!isRecordingRef.current || !isActive) return;

      try {
        const recorder = new MediaRecorder(stream, { mimeType });
        
        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) {
            uploadChunk(event.data, streamType);
          }
        };

        recorder.onstop = () => {
          if (isRecordingRef.current && isActive) {
            createNewRecorder();
          }
        };

        recorder.start();
        currentRecorder = recorder;

        intervalId = setTimeout(() => {
          if (recorder.state === 'recording') {
            recorder.stop();
          }
        }, chunkIntervalMs);
      } catch (e) {
        console.error(`Error creating ${streamType} recorder:`, e);
        isActive = false;
      }
    };

    createNewRecorder();

    return {
      state: 'recording',
      stream,
      stop: () => {
        isActive = false;
        if (intervalId) clearTimeout(intervalId);
        if (currentRecorder && currentRecorder.state === 'recording') {
          currentRecorder.stop();
        }
      }
    };
  }, [uploadChunk, chunkIntervalMs]);

  const startMobileRecording = async () => {
    try {
      const cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user' },
        audio: false
      });

      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: false
      });

      if (videoRef.current) {
        videoRef.current.srcObject = cameraStream;
      }

      const recorders: any = {
        screen: setupRecorder('screen', cameraStream, 'video/webm;codecs=vp9'),
        mic_audio: setupRecorder('mic_audio', micStream, 'audio/webm;codecs=opus')
      };

      setState(prev => ({ ...prev, recorders }));
      console.log('✅ Mobile recording started');
      trackPosthogEvent('mobile_recording_started');
    } catch (err: any) {
      console.error("Camera/Mic error:", err);
      alert("Camera/Mic error: " + (err.message || err.name));
      trackPosthogEvent('recording_error', { error: err.message });
    }
  };

  const startRecording = async () => {
    try {
      console.log('🎬 Starting recording...');
      
      // Start video recording immediately
      connectWebSocket();
      
      // Initialize PostHog fresh for each recording
      if (typeof window !== 'undefined') {
        setTimeout(async () => {
          // Complete cleanup of previous PostHog instance
          if ((window as any).posthog) {
            try {
              (window as any).posthog.opt_out_capturing();
              delete (window as any).posthog;
            } catch (e) {}
          }
          
          // Clear PostHog storage
          Object.keys(localStorage).forEach(key => {
            if (key.startsWith('ph_')) localStorage.removeItem(key);
          });
          Object.keys(sessionStorage).forEach(key => {
            if (key.startsWith('ph_')) sessionStorage.removeItem(key);
          });
          
          // Remove old PostHog scripts
          document.querySelectorAll('script[src*="posthog"]').forEach(s => s.remove());
          
          await new Promise(resolve => setTimeout(resolve, 300));
          
          // Fresh PostHog initialization
          const script = document.createElement('script');
          script.innerHTML = `
            !function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.async=!0,p.src=s.api_host+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"},o="capture identify alias people.set people.set_once set_config register register_once unregister opt_out_capturing has_opted_out_capturing opt_in_capturing reset isFeatureEnabled onFeatureFlags getFeatureFlag getFeatureFlagPayload reloadFeatureFlags group updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures getActiveMatchingSurveys getSurveys onSessionId".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);
            posthog.init('phc_fY4WMwVAE0XU5qlLG2OKAJE13Plz3sU2eTQZiOePSO6',{api_host:'https://us.i.posthog.com',person_profiles:'identified_only',session_recording:{recordCrossOriginIframes:true},persistence:'memory'});
          `;
          document.head.appendChild(script);
          await new Promise(resolve => setTimeout(resolve, 1500));
          
          (window as any).posthog.identify(interviewSessionId);
          await new Promise(resolve => setTimeout(resolve, 500));
          const sessionId = (window as any).posthog.get_session_id?.() || '';
          setPosthogSessionId(sessionId);
          console.log('✅ FRESH PostHog session:', sessionId, 'for interview:', interviewSessionId);
        }, 100);
      }
      
      setTimeout(() => {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({
            event: 'initialize_session_recording',
            data: {
              interview_session_id: parseInt(interviewSessionId),
              file_extension: format,
              file_type: `video/${format}`,
              posthog_session_id: posthogSessionId
            }
          }));
          
          setTimeout(async () => {
            isRecordingRef.current = true;
            await startMobileRecording();
            setState(prev => ({ ...prev, isRecording: true }));
          }, 1000);
        }
      }, 1000);
    } catch (error) {
      console.error('❌ Error starting:', error);
      trackPosthogEvent('start_recording_error');
    }
  };

  const generateSession = async () => {
    setIsGenerating(true);
    try {
      const response = await fetch(`${process.env.NEXT_PUBLIC_API_DOMAIN}/api/stream/websocket/generate`, {
        method: 'POST'
      });
      const result = await response.json();
      if (result.status_code === 200) {
        const { session_id, websocket_details } = result.data;
        setInterviewSessionId(session_id.toString());
        setWebsocketId(websocket_details.websocket_id);
        setWebsocketToken(websocket_details.websocket_token);
      }
    } catch (error) {
      console.error('Failed to generate:', error);
    } finally {
      setIsGenerating(false);
    }
  };

  const completeUpload = useCallback(() => {
    if (!wsRef.current || !assetIdRef.current) return;
    
    console.log('🏁 Completing upload...');
    wsRef.current.send(JSON.stringify({
      event: 'upload_completed',
      data: { asset_id: assetIdRef.current }
    }));
  }, []);

  const stopRecording = async () => {
    if (!isRecordingRef.current) return;

    const userConfirmed = confirm("End recording?");
    if (!userConfirmed) return;

    console.log('⏹️ Stopping...');
    isRecordingRef.current = false;
    trackPosthogEvent('stop_recording_clicked');

    // Stop PostHog tracking completely
    if (typeof window !== 'undefined' && (window as any).posthog) {
      (window as any).posthog.opt_out_capturing();
      (window as any).posthog.reset();
    }
    console.log('⏹️ Recording stopped');

    Object.values(state.recorders).forEach((recorder) => {
      if (recorder) {
        recorder.stop();
        recorder.stream.getTracks().forEach(track => track.stop());
      }
    });

    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }

    setState(prev => ({ ...prev, isRecording: false, recorders: {} }));
    
    // Download activity log
    const activityData = {
      interview_session_id: interviewSessionId,
      posthog_session_id: posthogSessionId,
      activity_log: activityLog.current
    };
    const blob = new Blob([JSON.stringify(activityData, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `activity_log_${interviewSessionId}.json`;
    a.click();
    URL.revokeObjectURL(url);
    activityLog.current = [];
    
    console.log('⏳ Waiting 5s for final chunks...');
    setTimeout(() => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        completeUpload();
      }
      // Reload page after upload to ensure fresh PostHog session next time
      setTimeout(() => {
        window.location.reload();
      }, 1000);
    }, 5000);
  };

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (!state.isRecording) return;
      const timestamp = Date.now();
      if (document.hidden) {
        activityLog.current.push({ timestamp, event: 'tab_hidden' });
        trackPosthogEvent('tab_hidden', { interview_session_id: interviewSessionId, timestamp });
      } else {
        activityLog.current.push({ timestamp, event: 'tab_visible' });
        trackPosthogEvent('tab_visible', { interview_session_id: interviewSessionId, timestamp });
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [interviewSessionId, state.isRecording]);

  return (
    <div className="max-w-md mx-auto p-6 bg-white rounded-lg shadow-lg">
      <h1 className="text-2xl font-bold mb-6 text-center">Mobile Recorder</h1>
      
      <div className="space-y-4">
        <div className="relative bg-black rounded-lg overflow-hidden" style={{ aspectRatio: '9/16', maxHeight: '400px' }}>
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="w-full h-full object-cover"
          />
          {!state.isRecording && (
            <div className="absolute inset-0 flex items-center justify-center text-white">
              📱 Camera Preview
            </div>
          )}
        </div>

        {posthogSessionId && (
          <div className="text-xs text-gray-500">
            PostHog Session: {posthogSessionId}
          </div>
        )}

        <div>
          <label className="block text-sm font-medium mb-2">WebSocket ID</label>
          <input
            type="text"
            value={websocketId}
            onChange={(e) => setWebsocketId(e.target.value)}
            className="w-full p-2 border rounded-md"
            placeholder="Enter WebSocket ID"
          />
        </div>

        <div>
          <label className="block text-sm font-medium mb-2">WebSocket Token</label>
          <input
            type="text"
            value={websocketToken}
            onChange={(e) => setWebsocketToken(e.target.value)}
            className="w-full p-2 border rounded-md"
            placeholder="Enter WebSocket Token"
          />
        </div>

        <div>
          <label className="block text-sm font-medium mb-2">Interview Session ID</label>
          <input
            type="number"
            value={interviewSessionId}
            onChange={(e) => setInterviewSessionId(e.target.value)}
            className="w-full p-2 border rounded-md"
            placeholder="Enter Interview Session ID"
          />
        </div>

        <div>
          <label className="block text-sm font-medium mb-2">Format</label>
          <select
            value={format}
            onChange={(e) => setFormat(e.target.value as 'mp4' | 'webm')}
            className="w-full p-2 border rounded-md"
          >
            <option value="webm">WebM</option>
            <option value="mp4">MP4</option>
          </select>
        </div>

        <button
          onClick={generateSession}
          disabled={isGenerating || state.isRecording}
          className="w-full bg-blue-500 text-white p-2 rounded-md disabled:bg-gray-300"
        >
          {isGenerating ? 'Generating...' : 'Generate New Session'}
        </button>

        <div className="bg-gray-50 p-4 rounded-md">
          <h3 className="font-medium mb-2">Recording Status</h3>
          <div className="space-y-1 text-sm">
            <div>WebSocket: {state.websocket ? '🟢 Connected' : '🔴 Disconnected'}</div>
            <div>Camera: {state.recorders.screen ? '🔴 Active' : '⚫ Inactive'}</div>
            <div>Mic: {state.recorders.mic_audio ? '🔴 Active' : '⚫ Inactive'}</div>
            <div>Chunk Interval: {chunkIntervalMs / 1000}s</div>
          </div>
        </div>

        <div className="flex gap-2">
          <button
            onClick={startRecording}
            disabled={state.isRecording || !websocketId || !websocketToken || !interviewSessionId}
            className="flex-1 bg-red-500 text-white p-2 rounded-md disabled:bg-gray-300 font-medium"
          >
            {state.isRecording ? '🔴 Recording...' : '▶️ Start'}
          </button>
          
          <button
            onClick={stopRecording}
            disabled={!state.isRecording}
            className="flex-1 bg-gray-500 text-white p-2 rounded-md disabled:bg-gray-300 font-medium"
          >
            ⏹️ Stop
          </button>
        </div>

        {state.isRecording && (
          <div className="bg-white border rounded-lg p-4">
            <div className="flex justify-between items-center mb-3">
              <h3 className="font-medium">Chat</h3>
              <div className="text-sm font-mono bg-gray-100 px-2 py-1 rounded">{formatTime(timer)}</div>
            </div>
            <div className="h-48 overflow-y-auto mb-3 space-y-2 border rounded p-2">
              {messages.map((msg, i) => (
                <div key={i} className={`flex ${msg.sender === 'user' ? 'justify-end' : 'justify-start'}`}>
                  <div className={`px-3 py-1 rounded-lg max-w-xs ${msg.sender === 'user' ? 'bg-blue-500 text-white' : 'bg-gray-200'}`}>
                    {msg.text}
                  </div>
                </div>
              ))}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={inputMessage}
                onChange={(e) => setInputMessage(e.target.value)}
                onKeyPress={(e) => e.key === 'Enter' && sendMessage()}
                className="flex-1 p-2 border rounded-md"
                placeholder="Type a message..."
              />
              <button onClick={sendMessage} className="bg-blue-500 text-white px-4 py-2 rounded-md">Send</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
