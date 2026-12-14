//! Hardware H.264 through Media Foundation: the GPU vendor's encoder MFT (NVENC, Quick Sync, AMF), fed with
//! D3D11 NV12 textures through an IMFDXGIDeviceManager. Low latency, peak-constrained VBR, no B-frames, long GOP with
//! keyframes on demand, tuned for screen content. Resolution never changes under congestion: frames are dropped
//! instead (see whip::FrameSink).

use super::gpu::Gpu;
use crate::h264;
use anyhow::{Context, Result, anyhow, bail};
use std::mem::ManuallyDrop;
use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Variant::VARIANT;
use windows::core::{GUID, Interface};

pub struct Encoder {
    transform: IMFTransform,
    events: Option<IMFMediaEventGenerator>,
    codec: Option<ICodecAPI>,
    _manager: IMFDXGIDeviceManager,
    input_id: u32,
    output_id: u32,
    provides_samples: bool,
    output_size: u32,
    sequence_header: Vec<u8>,
    frame_duration: i64,
    /// Next input frame must be encoded as an IDR (viewer PLI/FIR, layer switch, periodic safety net).
    want_idr: bool,
    pub name: String,
}

/// One encoded access unit.
pub struct Encoded {
    pub data: Vec<u8>,
    /// 100 ns units
    pub time: i64,
    pub keyframe: bool,
}

/// CODECAPI_AVScenarioInfo (codecapi.h): tells the vendor MFT what it encodes.
const AV_SCENARIO_INFO: GUID = GUID::from_u128(0xb28a6e64_3ff9_446a_8a4b_0d7a53413236);
/// eAVScenarioInfo_DisplayRemoting: screen content. NVENC, Quick Sync and AMF tune for sharp text and static areas
/// (keeping detail rather than smoothing); encoders that do not know it ignore it.
const SCENARIO_DISPLAY_REMOTING: u32 = 1;

/// Peak bitrate for peak-constrained VBR: 4/3 of the mean (6 -> 8 Mbps for the full layer).
pub fn peak_bitrate(mean: u32) -> u32 {
    mean.saturating_mul(4) / 3
}

/// Encoder GOP in frames: long enough that only requests and the pipeline's safety net (KEYFRAME_SAFETY) make
/// keyframes. Static screens are fed at 5 fps, so a frame count is only an upper bound in time.
fn gop_frames(fps: u32) -> u32 {
    fps.max(1) * 60
}

fn set_codec(codec: &ICodecAPI, key: &GUID, value: VARIANT) {
    // Not every encoder supports every knob; a refusal is not fatal.
    let _ = unsafe { codec.SetValue(key, &value) };
}

fn adapter_luid(gpu: &Gpu) -> Option<u64> {
    let dxgi: IDXGIDevice = gpu.device.cast().ok()?;
    let desc = unsafe { dxgi.GetAdapter().ok()?.GetDesc().ok()? };
    Some(((desc.AdapterLuid.HighPart as u32 as u64) << 32) | desc.AdapterLuid.LowPart as u64)
}

fn video_type(subtype: &GUID, w: u32, h: u32, fps: u32) -> Result<IMFMediaType> {
    unsafe {
        let t = MFCreateMediaType()?;
        t.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        t.SetGUID(&MF_MT_SUBTYPE, subtype)?;
        t.SetUINT64(&MF_MT_FRAME_SIZE, (u64::from(w) << 32) | u64::from(h))?;
        t.SetUINT64(&MF_MT_FRAME_RATE, (u64::from(fps) << 32) | 1)?;
        t.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1u64 << 32) | 1)?;
        t.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        Ok(t)
    }
}

impl Encoder {
    pub fn new(gpu: &Gpu, width: u32, height: u32, fps: u32, bitrate_bps: u32) -> Result<Self> {
        let input = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_NV12 };
        let output = MFT_REGISTER_TYPE_INFO { guidMajorType: MFMediaType_Video, guidSubtype: MFVideoFormat_H264 };
        let mut activates: *mut Option<IMFActivate> = std::ptr::null_mut();
        let mut count = 0u32;
        unsafe {
            MFTEnumEx(
                MFT_CATEGORY_VIDEO_ENCODER,
                MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
                Some(&input),
                Some(&output),
                &mut activates,
                &mut count,
            )
            .context("MFTEnumEx")?;
        }
        if count == 0 || activates.is_null() {
            bail!("no hardware H.264 encoder found (NVENC / Quick Sync / AMF driver missing?)");
        }
        let list: Vec<IMFActivate> = unsafe {
            let slice = std::slice::from_raw_parts_mut(activates, count as usize);
            let v = slice.iter_mut().filter_map(Option::take).collect();
            CoTaskMemFree(Some(activates as *const _));
            v
        };

        // Prefer the encoder on the GPU our D3D11 device (and the captured display) lives on.
        let luid = adapter_luid(gpu);
        let mut ordered: Vec<&IMFActivate> = list.iter().collect();
        ordered.sort_by_key(|a| {
            let l = unsafe { a.GetUINT64(&MFT_ENUM_ADAPTER_LUID).ok() };
            if luid.is_some() && l == luid { 0 } else { 1 }
        });

        let mut last_err = anyhow!("no usable hardware encoder");
        for activate in ordered {
            match Self::setup(gpu, activate, width, height, fps, bitrate_bps) {
                Ok(enc) => return Ok(enc),
                Err(e) => {
                    tracing::warn!("encoder candidate failed: {e:#}");
                    unsafe {
                        let _ = activate.ShutdownObject();
                    }
                    last_err = e;
                }
            }
        }
        Err(last_err)
    }

    fn setup(gpu: &Gpu, activate: &IMFActivate, width: u32, height: u32, fps: u32, bitrate: u32) -> Result<Self> {
        unsafe {
            let name = {
                let mut p = windows::core::PWSTR::null();
                let mut len = 0u32;
                if activate.GetAllocatedString(&MFT_FRIENDLY_NAME_Attribute, &mut p, &mut len).is_ok() && !p.is_null() {
                    let s = p.to_string().unwrap_or_default();
                    CoTaskMemFree(Some(p.0 as *const _));
                    s
                } else {
                    "hardware H.264 encoder".to_string()
                }
            };
            let transform: IMFTransform = activate.ActivateObject().context("activate encoder")?;
            let attrs = transform.GetAttributes().context("encoder attributes")?;
            let is_async = attrs.GetUINT32(&MF_TRANSFORM_ASYNC).unwrap_or(0) == 1;
            if is_async {
                attrs.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1).context("unlock async MFT")?;
            }

            let mut token = 0u32;
            let mut manager = None;
            MFCreateDXGIDeviceManager(&mut token, &mut manager).context("DXGI device manager")?;
            let manager = manager.ok_or_else(|| anyhow!("no DXGI device manager"))?;
            manager.ResetDevice(&gpu.device, token).context("ResetDevice")?;
            transform
                .ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, manager.as_raw() as usize)
                .context("encoder does not take our D3D11 device")?;

            let mut ins = [0u32];
            let mut outs = [0u32];
            if transform.GetStreamIDs(&mut ins, &mut outs).is_err() {
                ins = [0];
                outs = [0];
            }
            let (input_id, output_id) = (ins[0], outs[0]);

            let codec = transform.cast::<ICodecAPI>().ok();
            let mut rc = "default rate control";
            if let Some(c) = &codec {
                // Peak-constrained VBR rather than CBR: the same quality while the picture changes (up to the peak),
                // but a static slide converges to sharp text and then costs little, where CBR pads with filler.
                // Measured on AMF with a text slide: CBR 3 Mbps + 2 s GOP = 31.6-39.4 dB PSNR on the text, pumping
                // with every keyframe; PCVBR 6/8 Mbps + long GOP = 41 dB on the first frame, 46.7 dB after 2 s.
                let vbr = c
                    .SetValue(
                        &CODECAPI_AVEncCommonRateControlMode,
                        &VARIANT::from(eAVEncCommonRateControlMode_PeakConstrainedVBR.0 as u32),
                    )
                    .is_ok();
                if vbr {
                    rc = "peak-constrained VBR";
                } else {
                    rc = "CBR";
                    set_codec(
                        c,
                        &CODECAPI_AVEncCommonRateControlMode,
                        VARIANT::from(eAVEncCommonRateControlMode_CBR.0 as u32),
                    );
                }
                set_codec(c, &CODECAPI_AVEncCommonMeanBitRate, VARIANT::from(bitrate));
                set_codec(c, &CODECAPI_AVEncCommonMaxBitRate, VARIANT::from(peak_bitrate(bitrate)));
                set_codec(c, &CODECAPI_AVLowLatencyMode, VARIANT::from(true));
                // Long GOP: every keyframe restarts the text at keyframe quality (a blur every 2 s with the old
                // GOP). Keyframes come on request (PLI from the SFU) and from the pipeline's time-based safety net.
                set_codec(c, &CODECAPI_AVEncMPVGOPSize, VARIANT::from(gop_frames(fps)));
                set_codec(c, &CODECAPI_AVEncMPVDefaultBPictureCount, VARIANT::from(0u32));
                set_codec(c, &AV_SCENARIO_INFO, VARIANT::from(SCENARIO_DISPLAY_REMOTING));
            }

            // Output type first (encoders want it before the input type). Baseline profile when available.
            let out = video_type(&MFVideoFormat_H264, width, height, fps)?;
            out.SetUINT32(&MF_MT_AVG_BITRATE, bitrate)?;
            out.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base.0 as u32)?;
            // Same long GOP for MFTs that ignore CODECAPI_AVEncMPVGOPSize.
            let _ = out.SetUINT32(&MF_MT_MAX_KEYFRAME_SPACING, gop_frames(fps));
            if transform.SetOutputType(output_id, &out, 0).is_err() {
                out.DeleteItem(&MF_MT_MPEG2_PROFILE)?;
                transform.SetOutputType(output_id, &out, 0).context("encoder refused the H.264 output type")?;
            }
            let inp = video_type(&MFVideoFormat_NV12, width, height, fps)?;
            transform.SetInputType(input_id, &inp, 0).context("encoder refused NV12 input")?;

            let sequence_header = transform
                .GetOutputCurrentType(output_id)
                .ok()
                .and_then(|t| {
                    let n = t.GetBlobSize(&MF_MT_MPEG_SEQUENCE_HEADER).ok()?;
                    let mut buf = vec![0u8; n as usize];
                    t.GetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, &mut buf, None).ok()?;
                    Some(h264::sequence_header_annex_b(&buf))
                })
                .unwrap_or_default();

            let info = transform.GetOutputStreamInfo(output_id)?;
            let provides_samples = info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32) != 0;

            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;

            let events = if is_async { Some(transform.cast::<IMFMediaEventGenerator>()?) } else { None };
            tracing::info!(
                "encoder: {name} ({}), {width}x{height} @ {fps} fps, {} kbps ({rc}, peak {} kbps)",
                if is_async { "async" } else { "sync" },
                bitrate / 1000,
                peak_bitrate(bitrate) / 1000
            );
            Ok(Self {
                transform,
                events,
                codec,
                _manager: manager,
                input_id,
                output_id,
                provides_samples,
                output_size: info.cbSize.max(1 << 20),
                sequence_header,
                frame_duration: 10_000_000 / i64::from(fps.max(1)),
                want_idr: true,
                name,
            })
        }
    }

    /// Asks for an IDR on the next input frame. Two ways, because vendors differ: the per-sample picture type
    /// (honoured by the NVIDIA, Intel and AMD MFTs) and the older CODECAPI_AVEncVideoForceKeyFrame.
    pub fn force_keyframe(&mut self) {
        self.want_idr = true;
        if let Some(c) = &self.codec {
            set_codec(c, &CODECAPI_AVEncVideoForceKeyFrame, VARIANT::from(1u32));
        }
    }

    fn input_sample(&mut self, texture: &ID3D11Texture2D, time: i64) -> Result<IMFSample> {
        let idr = std::mem::take(&mut self.want_idr);
        unsafe {
            let buffer = MFCreateDXGISurfaceBuffer(&ID3D11Texture2D::IID, texture, 0, false)?;
            let sample = MFCreateSample()?;
            sample.AddBuffer(&buffer)?;
            sample.SetSampleTime(time)?;
            sample.SetSampleDuration(self.frame_duration)?;
            if idr {
                let _ = sample.SetUINT32(&MFSampleExtension_VideoEncodePictureType, eAVEncH264PictureType_IDR.0 as u32);
            }
            Ok(sample)
        }
    }

    /// Pulls one output sample; Ok(None) when the encoder needs more input.
    fn pull(&mut self) -> Result<Option<Encoded>> {
        unsafe {
            let sample = if self.provides_samples {
                None
            } else {
                let s = MFCreateSample()?;
                s.AddBuffer(&MFCreateMemoryBuffer(self.output_size)?)?;
                Some(s)
            };
            let mut buffers = [MFT_OUTPUT_DATA_BUFFER {
                dwStreamID: self.output_id,
                pSample: ManuallyDrop::new(sample),
                dwStatus: 0,
                pEvents: ManuallyDrop::new(None),
            }];
            let mut status = 0u32;
            let r = self.transform.ProcessOutput(0, &mut buffers, &mut status);
            let sample = ManuallyDrop::take(&mut buffers[0].pSample);
            drop(ManuallyDrop::take(&mut buffers[0].pEvents));
            match r {
                Ok(()) => {}
                Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(None),
                Err(e) if e.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                    let t = self.transform.GetOutputAvailableType(self.output_id, 0)?;
                    self.transform.SetOutputType(self.output_id, &t, 0)?;
                    return Ok(None);
                }
                Err(e) => return Err(e).context("ProcessOutput"),
            }
            let Some(sample) = sample else { return Ok(None) };
            let buffer = sample.ConvertToContiguousBuffer()?;
            let mut ptr = std::ptr::null_mut();
            let mut len = 0u32;
            buffer.Lock(&mut ptr, None, Some(&mut len))?;
            let mut data = std::slice::from_raw_parts(ptr, len as usize).to_vec();
            buffer.Unlock()?;
            let keyframe = sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) == 1 || h264::is_idr(&data);
            if keyframe && !h264::has_sps(&data) && !self.sequence_header.is_empty() {
                let mut with_header = self.sequence_header.clone();
                with_header.extend_from_slice(&data);
                data = with_header;
            }
            Ok(Some(Encoded { data, time: sample.GetSampleTime().unwrap_or(0), keyframe }))
        }
    }

    /// Runs one step of the encoder. `next_input` blocks until a frame is ready (or returns None to stop);
    /// `output` receives encoded access units. Returns false when `next_input` asked to stop.
    pub fn step(
        &mut self,
        next_input: &mut dyn FnMut() -> Option<(ID3D11Texture2D, i64)>,
        output: &mut dyn FnMut(Encoded),
    ) -> Result<bool> {
        match self.events.clone() {
            Some(events) => {
                let event =
                    unsafe { events.GetEvent(MEDIA_EVENT_GENERATOR_GET_EVENT_FLAGS(0)) }.context("encoder event")?;
                let kind = unsafe { event.GetType()? };
                if kind == METransformNeedInput.0 as u32 {
                    let Some((tex, time)) = next_input() else { return Ok(false) };
                    let sample = self.input_sample(&tex, time)?;
                    unsafe { self.transform.ProcessInput(self.input_id, &sample, 0) }.context("ProcessInput")?;
                } else if kind == METransformHaveOutput.0 as u32 {
                    if let Some(e) = self.pull()? {
                        output(e);
                    }
                }
                Ok(true)
            }
            None => {
                let Some((tex, time)) = next_input() else { return Ok(false) };
                let sample = self.input_sample(&tex, time)?;
                unsafe { self.transform.ProcessInput(self.input_id, &sample, 0) }.context("ProcessInput")?;
                while let Some(e) = self.pull()? {
                    output(e);
                }
                Ok(true)
            }
        }
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        unsafe {
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            let _ = self.transform.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
        }
    }
}
