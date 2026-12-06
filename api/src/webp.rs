use std::ptr;

use libwebp_sys::*;

pub(crate) const QUALITY: f32 = 82.0;
pub(crate) const ANIMATION_QUALITY: f32 = 75.0;

pub(crate) fn still_rgba(rgba: &[u8], width: u32, height: u32, quality: f32) -> Option<Vec<u8>> {
    encode_simple(rgba, width, height, 4, quality)
}

pub(crate) fn still_rgb(rgb: &[u8], width: u32, height: u32, quality: f32) -> Option<Vec<u8>> {
    encode_simple(rgb, width, height, 3, quality)
}

fn encode_simple(pixels: &[u8], width: u32, height: u32, channels: usize, quality: f32) -> Option<Vec<u8>> {
    let stride = (width as usize).checked_mul(channels)?;
    if width == 0 || height == 0 || pixels.len() != stride.checked_mul(height as usize)? {
        return None;
    }
    let mut out: *mut u8 = ptr::null_mut();
    let len = unsafe {
        if channels == 4 {
            WebPEncodeRGBA(pixels.as_ptr(), width as i32, height as i32, stride as i32, quality, &mut out)
        } else {
            WebPEncodeRGB(pixels.as_ptr(), width as i32, height as i32, stride as i32, quality, &mut out)
        }
    };
    if out.is_null() {
        return None;
    }
    let bytes = (len > 0).then(|| unsafe { std::slice::from_raw_parts(out, len) }.to_vec());
    unsafe { WebPFree(out.cast()) };
    bytes
}

pub(crate) struct Animation {
    enc: *mut WebPAnimEncoder,
    config: WebPConfig,
    width: u32,
    height: u32,
    frames: usize,
}

impl Animation {
    pub(crate) fn new(width: u32, height: u32, quality: f32) -> Option<Animation> {
        if width == 0 || height == 0 || width > 16383 || height > 16383 {
            return None;
        }
        unsafe {
            let abi = WebPGetMuxABIVersion();
            let mut opts = std::mem::MaybeUninit::<WebPAnimEncoderOptions>::zeroed();
            if WebPAnimEncoderOptionsInitInternal(opts.as_mut_ptr(), abi) == 0 {
                return None;
            }
            let mut opts = opts.assume_init();
            opts.anim_params.loop_count = 0;
            let mut config = std::mem::MaybeUninit::<WebPConfig>::zeroed();
            if WebPConfigInitInternal(config.as_mut_ptr(), WebPPreset::WEBP_PRESET_DEFAULT, quality, WEBP_ENCODER_ABI_VERSION as i32) == 0 {
                return None;
            }
            let config = config.assume_init();
            let enc = WebPAnimEncoderNewInternal(width as i32, height as i32, &opts, abi);
            if enc.is_null() {
                return None;
            }
            Some(Animation { enc, config, width, height, frames: 0 })
        }
    }

    pub(crate) fn add(&mut self, rgba: &[u8], at_ms: i32) -> bool {
        let stride = self.width as usize * 4;
        if rgba.len() != stride * self.height as usize {
            return false;
        }
        unsafe {
            let mut pic = std::mem::MaybeUninit::<WebPPicture>::zeroed();
            if WebPPictureInitInternal(pic.as_mut_ptr(), WEBP_ENCODER_ABI_VERSION as i32) == 0 {
                return false;
            }
            let mut pic = pic.assume_init();
            pic.use_argb = 1;
            pic.width = self.width as i32;
            pic.height = self.height as i32;
            let ok = WebPPictureImportRGBA(&mut pic, rgba.as_ptr(), stride as i32) != 0 && WebPAnimEncoderAdd(self.enc, &mut pic, at_ms, &self.config) != 0;
            WebPPictureFree(&mut pic);
            if ok {
                self.frames += 1;
            }
            ok
        }
    }

    pub(crate) fn finish(self, end_ms: i32) -> Option<Vec<u8>> {
        if self.frames == 0 {
            return None;
        }
        unsafe {
            if WebPAnimEncoderAdd(self.enc, ptr::null_mut(), end_ms, ptr::null()) == 0 {
                return None;
            }
            let mut data = std::mem::MaybeUninit::<WebPData>::zeroed().assume_init();
            if WebPAnimEncoderAssemble(self.enc, &mut data) == 0 {
                WebPDataClear(&mut data);
                return None;
            }
            let bytes = (!data.bytes.is_null() && data.size > 0).then(|| std::slice::from_raw_parts(data.bytes, data.size).to_vec());
            WebPDataClear(&mut data);
            bytes
        }
    }
}

impl Drop for Animation {
    fn drop(&mut self) {
        unsafe { WebPAnimEncoderDelete(self.enc) };
    }
}

unsafe impl Send for Animation {}
