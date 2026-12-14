//! Our own D3D11 device (never the show's) and the GPU converter: crop + scale + BGRA -> NV12 in one
//! ID3D11VideoProcessor blit. Frames never leave the GPU.

use anyhow::{Context, Result, anyhow};
use std::mem::ManuallyDrop;
use windows::Win32::Foundation::{HMODULE, RECT};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::core::Interface;

pub struct Gpu {
    pub device: ID3D11Device,
    pub context: ID3D11DeviceContext,
}

impl Gpu {
    pub fn new(gpu_priority: i32) -> Result<Self> {
        let mut device = None;
        let mut context = None;
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                Some(&[D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0]),
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .context("D3D11CreateDevice")?;
        }
        let device: ID3D11Device = device.ok_or_else(|| anyhow!("no D3D11 device"))?;
        let context = context.ok_or_else(|| anyhow!("no D3D11 context"))?;
        unsafe {
            // Media Foundation uses the device from its own threads.
            if let Ok(mt) = device.cast::<ID3D11Multithread>() {
                let _ = mt.SetMultithreadProtected(true);
            }
            // Yield to the show: our GPU work runs below normal priority.
            if let Ok(dxgi) = device.cast::<IDXGIDevice>() {
                let _ = dxgi.SetGPUThreadPriority(gpu_priority.clamp(-7, 7));
            }
        }
        Ok(Self { device, context })
    }

    pub fn texture(&self, width: u32, height: u32, format: DXGI_FORMAT, bind: u32) -> Result<ID3D11Texture2D> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: format,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: bind,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        };
        let mut tex = None;
        unsafe { self.device.CreateTexture2D(&desc, None, Some(&mut tex)) }.context("CreateTexture2D")?;
        tex.ok_or_else(|| anyhow!("no texture"))
    }
}

/// Our copy of the captured frame (BGRA, capture size): the capture pool's textures rotate under us.
pub fn staging_texture(gpu: &Gpu, width: u32, height: u32) -> Result<ID3D11Texture2D> {
    gpu.texture(
        width,
        height,
        DXGI_FORMAT_B8G8R8A8_UNORM,
        (D3D11_BIND_SHADER_RESOURCE.0 | D3D11_BIND_RENDER_TARGET.0) as u32,
    )
}

/// CPU-readable copy of the staging texture, for the black-picture watchdog (read every few seconds).
pub struct BlackProbe {
    readback: ID3D11Texture2D,
    width: u32,
    height: u32,
}

impl BlackProbe {
    pub fn new(gpu: &Gpu, width: u32, height: u32) -> Result<Self> {
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            MiscFlags: 0,
        };
        let mut tex = None;
        unsafe { gpu.device.CreateTexture2D(&desc, None, Some(&mut tex)) }.context("readback texture")?;
        Ok(Self { readback: tex.ok_or_else(|| anyhow!("no texture"))?, width, height })
    }

    /// True when every pixel of a 32x18 grid over `source` is (near) black.
    pub fn is_black(&self, gpu: &Gpu, source: &ID3D11Texture2D) -> Result<bool> {
        unsafe {
            gpu.context.CopyResource(&self.readback, source);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            gpu.context.Map(&self.readback, 0, D3D11_MAP_READ, 0, Some(&mut mapped)).context("map readback")?;
            let base = mapped.pData as *const u8;
            let pitch = mapped.RowPitch as usize;
            let mut black = true;
            'grid: for gy in 0..18u32 {
                let y = ((gy * 2 + 1) * self.height / 36) as usize;
                for gx in 0..32u32 {
                    let x = ((gx * 2 + 1) * self.width / 64) as usize;
                    let p = base.add(y * pitch + x * 4);
                    if *p > 16 || *p.add(1) > 16 || *p.add(2) > 16 {
                        black = false;
                        break 'grid;
                    }
                }
            }
            gpu.context.Unmap(&self.readback, 0);
            Ok(black)
        }
    }
}

/// Staging texture -> NV12 output textures of one size (a small pool, the encoder holds some of them).
pub struct Converter {
    video_context: ID3D11VideoContext,
    processor: ID3D11VideoProcessor,
    input_view: ID3D11VideoProcessorInputView,
    outputs: Vec<(ID3D11Texture2D, ID3D11VideoProcessorOutputView)>,
    next: usize,
    pub out_w: u32,
    pub out_h: u32,
}

impl Converter {
    /// `src_w/src_h`: capture size; `crop`: area of it to use; `out_w/out_h`: encoded size.
    pub fn new(
        gpu: &Gpu,
        staging: &ID3D11Texture2D,
        src_w: u32,
        src_h: u32,
        crop: RECT,
        out_w: u32,
        out_h: u32,
        pool: usize,
    ) -> Result<Self> {
        let video_device: ID3D11VideoDevice = gpu.device.cast().context("no D3D11 video device")?;
        let video_context: ID3D11VideoContext = gpu.context.cast().context("no D3D11 video context")?;
        let desc = D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
            InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
            InputFrameRate: DXGI_RATIONAL { Numerator: 60, Denominator: 1 },
            InputWidth: src_w,
            InputHeight: src_h,
            OutputFrameRate: DXGI_RATIONAL { Numerator: 60, Denominator: 1 },
            OutputWidth: out_w,
            OutputHeight: out_h,
            Usage: D3D11_VIDEO_USAGE_OPTIMAL_SPEED,
        };
        let enumerator =
            unsafe { video_device.CreateVideoProcessorEnumerator(&desc) }.context("video processor enumerator")?;
        let processor = unsafe { video_device.CreateVideoProcessor(&enumerator, 0) }.context("video processor")?;

        let in_desc = D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
            FourCC: 0,
            ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
            Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 {
                Texture2D: D3D11_TEX2D_VPIV { MipSlice: 0, ArraySlice: 0 },
            },
        };
        let mut input_view = None;
        unsafe { video_device.CreateVideoProcessorInputView(staging, &enumerator, &in_desc, Some(&mut input_view)) }
            .context("video processor input view")?;
        let input_view = input_view.ok_or_else(|| anyhow!("no input view"))?;

        let mut outputs = Vec::with_capacity(pool);
        for _ in 0..pool {
            let tex = gpu.texture(out_w, out_h, DXGI_FORMAT_NV12, D3D11_BIND_RENDER_TARGET.0 as u32)?;
            let out_desc = D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 { Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 } },
            };
            let mut view = None;
            unsafe { video_device.CreateVideoProcessorOutputView(&tex, &enumerator, &out_desc, Some(&mut view)) }
                .context("video processor output view (NV12 render target)")?;
            outputs.push((tex, view.ok_or_else(|| anyhow!("no output view"))?));
        }

        unsafe {
            video_context.VideoProcessorSetStreamFrameFormat(&processor, 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
            video_context.VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&crop));
            let full = RECT { left: 0, top: 0, right: out_w as i32, bottom: out_h as i32 };
            video_context.VideoProcessorSetStreamDestRect(&processor, 0, true, Some(&full));
            video_context.VideoProcessorSetOutputTargetRect(&processor, true, Some(&full));
            // sRGB desktop in, BT.709 limited-range video out.
            if let Ok(vc1) = video_context.cast::<ID3D11VideoContext1>() {
                vc1.VideoProcessorSetStreamColorSpace1(&processor, 0, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
                vc1.VideoProcessorSetOutputColorSpace1(&processor, DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709);
            }
        }

        Ok(Self { video_context, processor, input_view, outputs, next: 0, out_w, out_h })
    }

    /// Converts the staging texture's current content into the next NV12 texture of the pool and returns it.
    pub fn convert(&mut self) -> Result<ID3D11Texture2D> {
        let (tex, view) = &self.outputs[self.next];
        self.next = (self.next + 1) % self.outputs.len();
        let stream = D3D11_VIDEO_PROCESSOR_STREAM {
            Enable: true.into(),
            OutputIndex: 0,
            InputFrameOrField: 0,
            PastFrames: 0,
            FutureFrames: 0,
            ppPastSurfaces: std::ptr::null_mut(),
            pInputSurface: ManuallyDrop::new(Some(self.input_view.clone())),
            ppFutureSurfaces: std::ptr::null_mut(),
            ppPastSurfacesRight: std::ptr::null_mut(),
            pInputSurfaceRight: ManuallyDrop::new(None),
            ppFutureSurfacesRight: std::ptr::null_mut(),
        };
        let mut streams = [stream];
        let r = unsafe { self.video_context.VideoProcessorBlt(&self.processor, view, 0, &streams) };
        // Release the reference we put into the ManuallyDrop.
        unsafe { ManuallyDrop::drop(&mut streams[0].pInputSurface) };
        r.context("VideoProcessorBlt")?;
        Ok(tex.clone())
    }
}
