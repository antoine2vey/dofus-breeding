// The desktop app. It owns everything the old scripts/live-stack.ps1 started by hand: the engine and
// the companion (services.rs), the bridge in the game (injector.rs), and the restart of a frozen game
// and the pauses between the long phases (watchdog.rs). The window shows the same
// React app as the hosted version, talking to the engine on 127.0.0.1 with a key only it knows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod injector;
mod services;
mod watchdog;

use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use config::{data_dir, Config, Options, VALID_FUEL_STEPS};
use injector::GameStatus;
use serde::Serialize;
use services::{Job, Launch, Service, ServiceStatus};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WindowEvent};
use watchdog::Watchdog;

struct Desktop {
    config: Arc<Mutex<Config>>,
    game: Arc<Mutex<GameStatus>>,
    watchdog: Watchdog,
    engine: Service,
    companion: Service,
}

#[derive(Serialize)]
struct Info {
    url: String,
    token: String,
    version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    options: Options,
    game: GameStatus,
    engine: ServiceStatus,
    engine_answers: bool,
    companion: ServiceStatus,
    data_dir: String,
}

#[tauri::command]
fn info(app: AppHandle, d: State<'_, Desktop>) -> Info {
    let c = d.config.lock().unwrap();
    Info {
        url: format!("http://127.0.0.1:{}", c.port),
        token: c.token.clone(),
        version: app.package_info().version.to_string(),
    }
}

// async: it opens a connection, which must not hold up the window's thread.
#[tauri::command]
async fn status(d: State<'_, Desktop>) -> Result<Status, String> {
    let (options, port) = {
        let c = d.config.lock().unwrap();
        (c.options.clone(), c.port)
    };
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let game = d.game.lock().unwrap().clone();
    Ok(Status {
        options,
        game,
        engine: d.engine.status(),
        engine_answers: TcpStream::connect_timeout(&addr, Duration::from_millis(500)).is_ok(),
        companion: d.companion.status(),
        data_dir: data_dir().display().to_string(),
    })
}

/// Save the options; the companion starts again with them once it has finished what it is doing.
#[tauri::command]
fn set_options(options: Options, d: State<'_, Desktop>) -> Result<(), String> {
    if !["dragodinde", "muldo", "volkorne"].contains(&options.species.as_str()) {
        return Err(format!("espèce inconnue : {}", options.species));
    }
    if let Some(step) = options.fuel_steps.iter().find(|step| !VALID_FUEL_STEPS.contains(*step)) {
        return Err(format!("palier de jauge inconnu : {step}"));
    }
    let mut c = d.config.lock().unwrap();
    if c.options == options {
        return Ok(());
    }
    let next = Config { options, ..c.clone() };
    config::save(&next).map_err(|e| format!("réglages non enregistrés : {e}"))?;
    *c = next;
    drop(c);
    d.companion.restart();
    Ok(())
}

#[tauri::command]
fn restart(service: String, d: State<'_, Desktop>) -> Result<(), String> {
    match service.as_str() {
        "engine" => d.engine.restart(),
        "companion" => d.companion.restart(),
        _ => return Err(format!("service inconnu : {service}")),
    }
    Ok(())
}

/// Close the game if it hangs or never logged in, and start it again.
// async: the watchdog may first have to end closing a game.
#[tauri::command(async)]
fn relaunch_game(d: State<'_, Desktop>) -> Result<(), String> {
    d.watchdog.relaunch()
}

#[tauri::command]
fn open_data_dir() {
    let _ = Command::new("explorer.exe").arg(data_dir()).spawn();
}

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn start_services(server: PathBuf, config: Arc<Mutex<Config>>) -> std::io::Result<(Service, Service)> {
    let job = Arc::new(Job::new()?);
    let logs = data_dir().join("logs");
    let node = server.join("node.exe");
    let engine = {
        let (node, script, config, logs) = (node.clone(), server.join("engine.mjs"), config.clone(), logs.clone());
        let log_dir = logs.display().to_string();
        Service::start("backend", logs, job.clone(), Duration::from_secs(5), move || {
            let c = config.lock().unwrap();
            Launch {
                node: node.clone(),
                script: script.clone(),
                args: vec![],
                env: vec![
                    ("DD_DESKTOP".into(), "1".into()),
                    ("DD_APP_TOKEN".into(), c.token.clone()),
                    ("HOST".into(), "127.0.0.1".into()),
                    ("PORT".into(), c.port.to_string()),
                    ("DATABASE_FILE".into(), data_dir().join("live.db").display().to_string()),
                    ("BACKUP_DIR".into(), data_dir().join("backups").display().to_string()),
                    ("DD_LIVE_LOG_DIR".into(), log_dir.clone()),
                    ("SPENDING_FILE".into(), data_dir().join("spending.json").display().to_string()),
                    ("PAUSE_FILE".into(), watchdog::pause_file().display().to_string()),
                ],
            }
        })
    };
    // A cross in progress takes up to 40 s: let the companion end it rather than cut it.
    let companion = Service::start("companion", logs, job, Duration::from_secs(45), move || {
        let c = config.lock().unwrap();
        let o = &c.options;
        let mut args: Vec<String> =
            ["--bridge", "--every", "5000", "--species", &o.species].iter().map(|s| s.to_string()).collect();
        if o.automate {
            args.extend(["--execute", "--survey", "60000", "--bar-survey", "60000"].map(String::from));
            // Given even with the purchases off: a trip they were switched off in still has to end.
            args.extend(["--spending-file".into(), data_dir().join("spending.json").display().to_string()]);
            args.extend(["--reopen-file".into(), watchdog::reopen_file().display().to_string()]);
            // Given even with the pauses off: the companion ends the one it comes back from.
            args.extend(["--pause-file".into(), watchdog::pause_file().display().to_string()]);
            // Nothing could be read after a return without the bridge.
            if o.auto_pause && o.auto_inject {
                args.push("--pause".into());
            }
            if o.refuel {
                let steps = o.fuel_steps.map(|step| step.to_string()).join(",");
                args.extend(["--refuel".into(), "--fuel-step".into(), steps]);
                if o.restock {
                    args.extend([
                        "--restock".into(),
                        "--daily-budget".into(),
                        o.daily_budget.to_string(),
                        "--kamas-reserve".into(),
                        o.kamas_reserve.to_string(),
                    ]);
                    if o.craft {
                        args.push("--craft".into());
                    }
                }
            }
            if o.optimakina {
                args.push("--optimakina".into());
            }
        }
        Launch {
            node: node.clone(),
            script: server.join("companion.mjs"),
            args,
            env: vec![
                ("DD_LIVE_BACKEND".into(), format!("http://127.0.0.1:{}", c.port)),
                ("DD_LIVE_TOKEN".into(), c.token.clone()),
            ],
        }
    });
    Ok((engine, companion))
}

/// Resource paths come back as `\\?\C:\…`, which node cannot load a script from.
fn plain(p: &Path) -> PathBuf {
    let s = p.display().to_string();
    PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .invoke_handler(tauri::generate_handler![info, status, set_options, restart, relaunch_game, open_data_dir])
        .setup(|app| {
            let config = Arc::new(Mutex::new(config::load()));
            let game = Arc::new(Mutex::new(GameStatus::default()));
            let server = plain(&app.path().resource_dir()?).join("server");
            let (engine, companion) = start_services(server, config.clone())?;
            {
                let config = config.clone();
                injector::start(game.clone(), move || config.lock().unwrap().options.auto_inject);
            }
            let watchdog = {
                let config = config.clone();
                watchdog::start(game.clone(), move || {
                    let o = &config.lock().unwrap().options;
                    watchdog::Allowed { automate: o.automate, restart: o.auto_restart, pause: o.auto_pause && o.auto_inject }
                })
            };
            app.manage(Desktop { config, game, watchdog, engine, companion });

            let open = MenuItem::with_id(app, "open", "Ouvrir", true, None::<&str>)?;
            let data = MenuItem::with_id(app, "data", "Dossier des données", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quitter (arrête l'automate)", true, None::<&str>)?;
            let mut tray = TrayIconBuilder::new()
                .tooltip("Élevage Dofus")
                .menu(&Menu::with_items(app, &[&open, &data, &quit])?)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "open" => show(app),
                    "data" => open_data_dir(),
                    "quit" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.hide();
                        }
                        // The companion may still be ending a cross: wait off the window's thread.
                        let app = app.clone();
                        std::thread::spawn(move || {
                            let d = app.state::<Desktop>();
                            d.companion.stop();
                            d.engine.stop();
                            app.exit(0);
                        });
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            Ok(())
        })
        // Closing the window leaves the engine running in the tray.
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                api.prevent_close();
                let _ = w.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("the app failed to start");
}
