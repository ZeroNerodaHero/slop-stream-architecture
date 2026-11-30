use std::collections::HashMap;

use glam::Vec2;
use inox2d::formats::inp::parse_inp;
use inox2d::puppet::Puppet as InoxPuppet;
use inox2d::render::InoxRendererExt;
use inox2d_opengl::OpenglRenderer;
use wasm_bindgen::prelude::*;

const NOT_ZERO: f32 = 1e-6;

#[wasm_bindgen]
pub struct Puppet {
	puppet: InoxPuppet,
	renderer: OpenglRenderer,
	values: HashMap<String, Vec2>,
	size: (u32, u32),
	first: bool,
}

#[wasm_bindgen]
impl Puppet {
	#[wasm_bindgen(constructor)]
	pub fn new(gl: web_sys::WebGl2RenderingContext, file: &[u8]) -> Result<Puppet, JsError> {
		let mut model = parse_inp(file).map_err(|err| JsError::new(&err.to_string()))?;
		model.puppet.init_transforms();
		model.puppet.init_rendering();
		model.puppet.init_params();
		model.puppet.init_physics();
		let renderer = OpenglRenderer::new(glow::Context::from_webgl2_context(gl), &model).map_err(|err| JsError::new(&err.to_string()))?;
		Ok(Puppet {
			puppet: model.puppet,
			renderer,
			values: HashMap::new(),
			size: (0, 0),
			first: true,
		})
	}

	pub fn set(&mut self, name: &str, x: f32, y: f32) {
		let value = if x == 0.0 && y == 0.0 { Vec2::new(NOT_ZERO, 0.0) } else { Vec2::new(x, y) };
		self.values.insert(name.to_owned(), value);
	}

	pub fn draw(&mut self, dt: f32, width: u32, height: u32, scale: f32, x: f32, y: f32) {
		if self.size != (width, height) {
			self.size = (width, height);
			self.renderer.resize(width, height);
		}
		self.renderer.camera.scale = Vec2::splat(scale);
		self.renderer.camera.position = Vec2::new(x, y);
		self.renderer.clear();
		self.puppet.begin_frame();
		if let Some(params) = self.puppet.param_ctx.as_mut() {
			for (name, value) in &self.values {
				let _ = params.set(name, *value);
			}
		}
		self.puppet.end_frame(if self.first { 0.0 } else { dt });
		self.first = false;
		self.renderer.on_begin_draw(&self.puppet);
		self.renderer.draw(&self.puppet);
		self.renderer.on_end_draw(&self.puppet);
	}
}
