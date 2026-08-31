import sys
import asyncio
import os
import warnings

# 1. Configuración prioritaria para Windows y Python 3.13 (Evita WinError 10054)
if sys.platform == "win32":
    try:
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    except Exception:
        pass

# Silenciar excepciones no críticas de cierre de socket en proactor
warnings.filterwarnings("ignore", category=RuntimeWarning, module="asyncio")

import streamlit as st
import tempfile
import time
import re
import cv2
import json
import threading
from datetime import datetime
from google import genai
from instagrapi import Client

st.set_page_config(page_title="Gestor y Publicador de Reels", page_icon="🎬", layout="wide")
st.title("🎬 Gestor de Reels CS2 con IA (Lotes, Trial y Programador)")

# Inicializar estados de sesión
if "reels_data" not in st.session_state:
    st.session_state["reels_data"] = {}

# Barra lateral: Credenciales y Opciones
with st.sidebar:
    st.header("⚙️ Configuración de Instagram")
    gemini_key = st.text_input("Gemini API Key", type="password")
    ig_user = st.text_input("Usuario de Instagram")
    ig_pass = st.text_input("Contraseña de Instagram", type="password")
    ig_2fa = st.text_input("Código 2FA (opcional)", type="password")
    
    st.divider()
    st.header("🧪 Modo de Publicación")
    is_trial = st.checkbox("Publicar como Reel de prueba (Trial Reel)", value=True)
    if is_trial:
        grad_mode = st.selectbox(
            "Estrategia de prueba:",
            options=["manual", "auto_performance"],
            format_func=lambda x: "Manual (Tú decides cuándo graduar)" if x == "manual" else "Automático por rendimiento"
        )
    else:
        grad_mode = "manual"

# Funciones de utilidad
def clean_ai_response(text: str) -> str:
    """Elimina saludos, introducciones y comillas de la IA."""
    cleaned = text.strip()
    if cleaned.startswith("```") and cleaned.endswith("```"):
        cleaned = re.sub(r"^```[a-zA-Z]*\n", "", cleaned)
        cleaned = re.sub(r"\n```$", "", cleaned)
    patterns = [
        r"^(¡?aquí tienes.*?:?\n*)",
        r"^(claro[!,.]* aquí está.*?:?\n*)",
        r"^(esta es una propuesta.*?:?\n*)",
        r"^(propuesta de descripción.*?:?\n*)",
        r"^(descripción para el reel.*?:?\n*)"
    ]
    for pat in patterns:
        cleaned = re.sub(pat, "", cleaned, flags=re.IGNORECASE).strip()
    return cleaned.strip(" \"'\n*")

def generate_thumbnail(video_p):
    """Extrae el primer frame del video como miniatura."""
    cap = cv2.VideoCapture(video_p)
    success, frame = cap.read()
    cap.release()
    if success:
        thumb_p = video_p.replace(".mp4", "_thumb.jpg").replace(".mov", "_thumb.jpg")
        cv2.imwrite(thumb_p, frame)
        return thumb_p
    return None

def upload_single_clip(cl, video_p, caption_text, trial_active, graduation_type):
    """Sube un clip a Instagram forzando los metadatos de Trial Reel."""
    thumb_file = generate_thumbnail(video_p)
    
    extra_data = {}
    if trial_active:
        strategy = "manual" if graduation_type == "manual" else "ss_performance"
        extra_data = {
            "is_trial_reel": True,
            "clips_share_preview_to_feed": "0",
            "share_to_feed": "0",
            "trial_params": {
                "graduation_strategy": strategy,
                "is_trial": True
            },
            "audience": "trial",
            "like_and_view_counts_disabled": "0"
        }

    try:
        cl.clip_upload(
            path=video_p,
            caption=caption_text,
            thumbnail=thumb_file if thumb_file and os.path.exists(thumb_file) else None,
            extra_data=extra_data if trial_active else {}
        )
    finally:
        if thumb_file and os.path.exists(thumb_file):
            try:
                os.remove(thumb_file)
            except Exception:
                pass

def schedule_worker(target_dt, video_p, caption_text, trial_active, graduation_type, username, password, two_fa, label):
    """Espera hasta la fecha/hora objetivo y ejecuta la publicación."""
    now = datetime.now()
    wait_seconds = (target_dt - now).total_seconds()
    if wait_seconds > 0:
        time.sleep(wait_seconds)
    try:
        cl = Client()
        if two_fa.strip():
            cl.login(username.strip(), password.strip(), verification_code=two_fa.strip())
        else:
            cl.login(username.strip(), password.strip())
        upload_single_clip(cl, video_p, caption_text, trial_active, graduation_type)
        print(f"[EXITO] Reel '{label}' publicado a las {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    except Exception as e:
        print(f"[ERROR] Falló publicación programada '{label}': {e}")

# Selector de archivos
uploaded_files = st.file_uploader(
    "📁 Selecciona uno o varios videos (.mp4, .mov)", 
    type=["mp4", "mov"], 
    accept_multiple_files=True
)

if uploaded_files and gemini_key:
    for f in uploaded_files:
        if f.name not in st.session_state["reels_data"]:
            with tempfile.NamedTemporaryFile(delete=False, suffix=os.path.splitext(f.name)[1]) as tmp:
                tmp.write(f.read())
                tmp_path = tmp.name
            
            st.session_state["reels_data"][f.name] = {
                "path": tmp_path,
                "caption": ""
            }

    st.divider()
    
    col_btn_ai, col_btn_pub_all = st.columns([1, 1])
    
    with col_btn_ai:
        if st.button("✨ Analizar y Generar Copy para TODOS los videos", use_container_width=True):
            with st.spinner("Generando descripciones estilo CS2/Gaming con Gemini..."):
                client_ai = genai.Client(api_key=gemini_key.strip())
                
                for idx, (fname, item) in enumerate(st.session_state["reels_data"].items()):
                    try:
                        video_ref = client_ai.files.upload(file=item["path"])
                        while video_ref.state.name == "PROCESSING":
                            time.sleep(2)
                            video_ref = client_ai.files.get(name=video_ref.name)

                        prompt = """
Analiza este clip de Counter-Strike 2 / gaming y genera ÚNICAMENTE la descripción para el Reel replicando exactamente el estilo del creador.

REGLAS DE FORMATO Y ESTILO:
1. Longitud: EXACTAMENTE 1 SOLA LÍNEA de texto antes de los hashtags. Prohibido escribir párrafos, explicaciones o saludos.
2. Tono: Gamer, directo, streamer argentino/latino, casual.
   - Si es jugada/fail/clip gracioso: frase corta y picante (ej: "si me pegan esa bala borro el juego", "hago enojar a luken en torneo", "nunca antes visto en cs2").
   - Si es utilidad/lineup/tutorial: frase concisa en mayúsculas o pregunta directa (ej: "LA MEJOR MOLOTOV PARA DUST2", "¿Como frenar el rush de baranda con una FB?", "APRENDE A REDOMINAR FONDO MUY FACIL").
3. Hashtags: Agrega entre 4 y 6 hashtags abajo separados por espacio, usando únicamente variaciones relevantes de: #cs2 #counterstrike2 #cs2clips #gamingreels #cs2tips #fyp #stream

RESPONDE DIRECTAMENTE EL TEXTO FINAL SIN COMILLAS, SIN INTRODUCCIONES Y SIN EMOJIS INNECESARIOS.
"""

                        response = client_ai.models.generate_content(
                            model="gemini-3.6-flash",
                            contents=[video_ref, prompt]
                        )
                        
                        clean_text = clean_ai_response(response.text)
                        st.session_state["reels_data"][fname]["caption"] = clean_text
                        st.session_state[f"txt_{idx}"] = clean_text
                    except Exception as e:
                        st.error(f"Error analizando {fname}: {e}")
                st.success("¡Descripciones generadas con éxito!")
                st.rerun()

    with col_btn_pub_all:
        if st.button("🚀 Publicar TODOS los Reels Ahora", use_container_width=True, type="primary"):
            if not ig_user or not ig_pass:
                st.error("Por favor ingresa usuario y contraseña en la barra lateral.")
            else:
                total_vids = len(st.session_state["reels_data"])
                prog_bar = st.progress(0, text="Iniciando sesión en Instagram...")
                try:
                    cl = Client()
                    if ig_2fa.strip():
                        cl.login(ig_user.strip(), ig_pass.strip(), verification_code=ig_2fa.strip())
                    else:
                        cl.login(ig_user.strip(), ig_pass.strip())
                    
                    for i, (fname, item) in enumerate(st.session_state["reels_data"].items()):
                        prog_bar.progress((i) / total_vids, text=f"Subiendo {fname} ({i+1}/{total_vids})...")
                        upload_single_clip(cl, item["path"], item["caption"], is_trial, grad_mode)
                        time.sleep(3)
                    
                    prog_bar.progress(1.0, text="¡Todos los Reels fueron subidos exitosamente!")
                    st.success(f"¡Se han publicado los {total_vids} Reels con éxito!")
                except Exception as e:
                    st.error(f"Error durante la subida masiva: {e}")

    st.divider()

    # Listado individual de videos
    st.header("📋 Lista de Reels")
    
    for idx, (fname, item) in enumerate(st.session_state["reels_data"].items()):
        with st.expander(f"🎬 Video: {fname}", expanded=True):
            col_vid, col_edit = st.columns([1, 1.4])
            
            with col_vid:
                st.video(item["path"])
                if st.button("Re-analizar solo este video", key=f"btn_ai_{idx}"):
                    with st.spinner("Analizando con Gemini..."):
                        client_ai = genai.Client(api_key=gemini_key.strip())
                        video_ref = client_ai.files.upload(file=item["path"])
                        while video_ref.state.name == "PROCESSING":
                            time.sleep(2)
                            video_ref = client_ai.files.get(name=video_ref.name)
                        
                        prompt = """
Analiza este clip de Counter-Strike 2 / gaming y genera ÚNICAMENTE la descripción para el Reel replicando exactamente el estilo del creador.
Reglas: 1 sola línea de texto directo y gamer (ej: "si me pegan esa bala borro el juego" o "LA MEJOR MOLOTOV PARA DUST2") + bloque de 4 a 6 hashtags (#cs2 #counterstrike2 #cs2clips #gamingreels #cs2tips #fyp). Sin introducciones ni saludos.
"""
                        resp = client_ai.models.generate_content(model="gemini-3.6-flash", contents=[video_ref, prompt])
                        clean_text = clean_ai_response(resp.text)
                        st.session_state["reels_data"][fname]["caption"] = clean_text
                        st.session_state[f"txt_{idx}"] = clean_text
                        st.rerun()

            with col_edit:
                if f"txt_{idx}" not in st.session_state:
                    st.session_state[f"txt_{idx}"] = item["caption"]

                updated_cap = st.text_area(
                    "Descripción y Hashtags (editable):",
                    height=120,
                    key=f"txt_{idx}"
                )
                st.session_state["reels_data"][fname]["caption"] = updated_cap
                
                st.subheader("📅 Opciones de Publicación Individual")
                col_d, col_t = st.columns(2)
                with col_d:
                    sched_date = st.date_input("Fecha", min_value=datetime.today().date(), key=f"date_{idx}")
                with col_t:
                    sched_time = st.time_input("Hora", key=f"time_{idx}")

                col_b1, col_b2 = st.columns(2)
                
                with col_b1:
                    if st.button(f"🚀 Publicar este Reel", key=f"pub_now_{idx}"):
                        if not ig_user or not ig_pass:
                            st.error("Ingresa usuario y contraseña en la barra lateral.")
                        else:
                            with st.spinner("Publicando Reel..."):
                                try:
                                    cl = Client()
                                    if ig_2fa.strip():
                                        cl.login(ig_user.strip(), ig_pass.strip(), verification_code=ig_2fa.strip())
                                    else:
                                        cl.login(ig_user.strip(), ig_pass.strip())
                                    upload_single_clip(cl, item["path"], updated_cap, is_trial, grad_mode)
                                    st.success(f"¡{fname} publicado exitosamente!")
                                except Exception as e:
                                    st.error(f"Error: {e}")

                with col_b2:
                    if st.button(f"⏰ Programar este Reel", key=f"pub_sched_{idx}"):
                        if not ig_user or not ig_pass:
                            st.error("Ingresa usuario y contraseña en la barra lateral.")
                        else:
                            scheduled_dt = datetime.combine(sched_date, sched_time)
                            if scheduled_dt <= datetime.now():
                                st.warning("La hora seleccionada ya pasó. Elige una hora futura.")
                            else:
                                t = threading.Thread(
                                    target=schedule_worker,
                                    args=(
                                        scheduled_dt, item["path"], updated_cap, is_trial, grad_mode,
                                        ig_user, ig_pass, ig_2fa, fname
                                    ),
                                    daemon=True
                                )
                                t.start()
                                st.success(f"¡Programado para el {scheduled_dt.strftime('%d/%m/%Y a las %H:%M')}! Mantén la app abierta.")