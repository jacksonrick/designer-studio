//! ONNX Runtime 会话：进程级环境 + 按模型文件缓存的 Session。
//!
//! - 一个进程只允许一个 [`ort::Environment`]，这里用全局单例；
//! - Session 按**模型文件绝对路径**缓存，避免每次推理重新加载几百 MB 权重；
//! - 推理是 CPU 密集的同步调用，统一用 `Mutex<Session>` 串行化（`Session::run` 需要 `&mut`）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use ort::environment::Environment;
use ort::session::Session;
use ort::session::builder::GraphOptimizationLevel;
use ort::value::Tensor;

/// 一次推理的输出张量（f32）
pub struct TensorOut {
    pub dims: Vec<i64>,
    pub data: Vec<f32>,
}

fn env_lock() -> &'static Mutex<Option<&'static Environment>> {
    static ENV: OnceLock<Mutex<Option<&'static Environment>>> = OnceLock::new();
    ENV.get_or_init(|| Mutex::new(None))
}

/// 取（或初始化）进程级 ONNX Runtime 环境。
fn environment() -> Result<&'static Environment, String> {
    let mut guard = env_lock()
        .lock()
        .map_err(|_| "ONNX Runtime 环境锁已损坏".to_string())?;
    if let Some(env) = *guard {
        return Ok(env);
    }

    let built = ort::init()
        .with_name("studio")
        .build()
        .map_err(|e| format!("初始化 ONNX Runtime 失败：{e}"))?;
    // 泄漏成 'static：环境必须活到进程结束（ONNX Runtime 内部持有指针）
    let leaked: &'static Environment = Box::leak(Box::new(built));
    *guard = Some(leaked);
    Ok(leaked)
}

fn cache() -> &'static Mutex<HashMap<PathBuf, Arc<Mutex<Session>>>> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<Session>>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn thread_count() -> usize {
    let n = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    n.clamp(1, 8)
}

/// 加载（或复用）一个模型文件的 Session
pub fn load(path: &Path) -> Result<Arc<Mutex<Session>>, String> {
    let key = path.to_path_buf();
    {
        let map = cache().lock().map_err(|_| "模型缓存锁已损坏".to_string())?;
        if let Some(found) = map.get(&key) {
            return Ok(found.clone());
        }
    }

    if !path.exists() {
        return Err(format!("模型文件不存在：{}", path.display()));
    }

    let env = environment()?;
    let session = Session::builder(env)
        .map_err(|e| format!("创建推理会话失败：{e}"))?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| format!("设置图优化级别失败：{e}"))?
        .with_intra_threads(thread_count())
        .map_err(|e| format!("设置推理线程数失败：{e}"))?
        .commit_from_file(path)
        .map_err(|e| format!("加载模型失败（{}）：{e}", path.display()))?;

    let arc = Arc::new(Mutex::new(session));
    let mut map = cache().lock().map_err(|_| "模型缓存锁已损坏".to_string())?;
    map.insert(key, arc.clone());
    Ok(arc)
}

/// 丢弃某个模型 id 下的全部会话（删除模型文件前必须调用，否则句柄悬空）
pub fn drop_sessions_for(model_id: &str) {
    if let Ok(mut map) = cache().lock() {
        map.retain(|path, _| !path.to_string_lossy().contains(&format!("/{model_id}/")));
    }
}

/// 模型输入名（按模型顺序），用于自检与错误提示
pub fn input_names(path: &Path) -> Result<Vec<String>, String> {
    let session = load(path)?;
    let guard = session.lock().map_err(|_| "推理会话锁已损坏".to_string())?;
    Ok(guard.inputs().iter().map(|o| o.name().to_string()).collect())
}

/// 模型输出名（按模型顺序）
pub fn output_names(path: &Path) -> Result<Vec<String>, String> {
    let session = load(path)?;
    let guard = session.lock().map_err(|_| "推理会话锁已损坏".to_string())?;
    Ok(guard.outputs().iter().map(|o| o.name().to_string()).collect())
}

/// 跑一次推理：输入是若干 `(名字, 形状, NCHW 连续数据)`，返回全部输出（按模型顺序）。
pub fn run_f32(
    path: &Path,
    inputs: Vec<(&str, Vec<i64>, Vec<f32>)>,
) -> Result<Vec<TensorOut>, String> {
    let session = load(path)?;
    let mut guard = session.lock().map_err(|_| "推理会话锁已损坏".to_string())?;

    let mut tensors: Vec<(std::borrow::Cow<'_, str>, ort::session::SessionInputValue<'_>)> =
        Vec::with_capacity(inputs.len());
    for (name, dims, data) in inputs {
        let expected: i64 = dims.iter().product::<i64>().max(0);
        if expected as usize != data.len() {
            return Err(format!(
                "输入「{name}」形状与数据长度不符：形状 {dims:?} 需要 {expected} 个元素，实际 {}",
                data.len()
            ));
        }
        let tensor = Tensor::from_array((dims, data))
            .map_err(|e| format!("构造输入张量「{name}」失败：{e}"))?;
        tensors.push((
            std::borrow::Cow::from(name),
            ort::session::SessionInputValue::from(tensor),
        ));
    }

    let outputs = guard
        .run(ort::session::SessionInputs::<0>::ValueMap(tensors))
        .map_err(|e| format!("推理失败（{}）：{e}", path.display()))?;

    let mut result = Vec::new();
    for (_, value) in outputs.iter() {
        let (shape, data) = value
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("读取输出张量失败（可能是非 f32 输出）：{e}"))?;
        result.push(TensorOut {
            dims: shape.to_vec(),
            data: data.to_vec(),
        });
    }
    Ok(result)
}

/// 跑一次推理并只取第一个输出
pub fn run_first(
    path: &Path,
    inputs: Vec<(&str, Vec<i64>, Vec<f32>)>,
) -> Result<TensorOut, String> {
    run_f32(path, inputs)?
        .into_iter()
        .next()
        .ok_or_else(|| "模型没有返回输出".to_string())
}

/// 单输入模型的便捷入口：输入名从模型里读（不同导出的名字不一样，硬编码容易踩坑）。
pub fn run_auto(path: &Path, dims: Vec<i64>, data: Vec<f32>) -> Result<TensorOut, String> {
    let session = load(path)?;
    let name = {
        let guard = session.lock().map_err(|_| "推理会话锁已损坏".to_string())?;
        guard
            .inputs()
            .first()
            .map(|o| o.name().to_string())
            .ok_or_else(|| "模型没有输入".to_string())?
    };
    run_first(path, vec![(name.as_str(), dims, data)])
}
