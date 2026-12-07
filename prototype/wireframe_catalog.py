"""Engineering 3D Wireframe Catalog & Idempotent SAG Knowledge Seeder (Pure Leaf).

Provides the canonical 12-model Wandering Earth II engineering wireframe registry
(synced with ``fui-we2/vendor/we2/we2-wire-models.js``), idempotent seeding into
MOSS's SQLite SAG knowledge base (``source='doc'``, ``owner_code='MOSS'`` so both
CS admins and C visitors can retrieve it), and strictly structured extraction of
``turn.wireframes`` from SAG hits via ``pointer_ref='wireframe:<id>'``.

Zero ``brain.*`` imports; zero natural-language regex guessing.
"""

from __future__ import annotations

import hashlib
from typing import Any, Iterable

from sag_embedding import NEURAL_MODEL, _resolve_bge_dir

WIREFRAME_PREFIX = "wireframe:"
WIREFRAME_SAG_SOURCE = "wireframe"
AUTO_RECALL_MIN_SCORE = 0.42
EXPLICIT_SEARCH_MIN_SCORE = 0.28
AUTO_RECALL_RUNNER_UP_MARGIN = 0.12


def _spec(
    wf_id: str, zh: str, en: str, film: str, note: str,
    view: dict[str, Any], build_order: str,
    parts: tuple[tuple[str, str, str], ...],
    doc_title: str, doc_content: str,
) -> dict[str, Any]:
    return {
        "id": wf_id, "zh": zh, "en": en, "film": film, "note": note,
        "view": view, "buildOrder": build_order,
        "parts": tuple({"id": pid, "zh": pzh, "en": pen} for pid, pzh, pen in parts),
        "doc_title": doc_title, "doc_content": doc_content,
    }


WIREFRAME_CATALOG: tuple[dict[str, Any], ...] = (
    _spec(
        "engine", "行星发动机 · 一号试验机", "No. 1 Planetary Test Engine", "WE2",
        "加蓬一号的七条宽腿落在环坝内。喷口有三个固定弧尺，指耳随外瓣内收、外张。",
        {"yaw": -24, "pitch": 22, "zoom": 1.16}, "y",
        (
            ("base", "外围环坝与桥台", "Perimeter dam"),
            ("tower", "中央承重柱", "Central pier"),
            ("buttress", "七向承重支腿", "Seven radial supports"),
            ("chamber", "承力环与喷口座", "Crown bearing"),
            ("nozzle", "七扇区喷口阵列", "Seven-sector outlet"),
            ("vanes", "分段矢量外瓣", "Segmented outer lip"),
            ("beam", "孔底发光面", "Recessed emission surfaces"),
        ),
        "工程3D线框档案：行星发动机 · 一号试验机 (No. 1 Planetary Test Engine)",
        "《流浪地球2》移山计划与流浪地球计划核心地表推进巨构——重元素核聚变推进器（行星发动机加蓬一号试验机）。"
        "通过岩石重元素聚变产生巨型等离子体垂直推力光柱，推动地球停转并驶离太阳系。"
        "主体由外围环坝与桥台、中央承重柱、七向放射状承重支腿、承力环与喷口座、七扇区二十四孔喷口阵列、"
        "二十一瓣可调节分段矢量外瓣与孔底发光面构成，喷口配有三组固定弧尺监测外瓣内收与外张行程。",
    ),
    _spec(
        "lunarEngine", "逐月卫星发动机 · 一号试验机", "No. 1 Lunar Test Engine", "WE2",
        "坎帕努斯环形山剖段，中央机体向前开十一口。下方双扇防护顶滑开后，可看见凹入坝底的席位。",
        {"yaw": -26, "pitch": 24, "zoom": 1.14}, "part",
        (
            ("regolith", "环形山内壁截面", "Crater wall section"),
            ("platform", "嵌壁双侧坝体", "Embedded retaining dam"),
            ("reactor", "中轴机体与联接梁", "Axial engine housing"),
            ("buffer", "后段缓冲墙", "Segmented buffer wall"),
            ("nozzle", "正面十一主次喷口", "Eleven forward outlets"),
            ("bunker", "坝底点火堡垒与下沉舱", "Recessed ignition shelter"),
            ("shutter", "操控区防护顶", "Shelter roof shutters"),
        ),
        "工程3D线框档案：逐月卫星发动机 · 一号试验机 (No. 1 Lunar Test Engine)",
        "《流浪地球2》逐月计划月面放逐推进装置——一号试验机坐落于月球坎帕努斯环形山内壁，"
        "用于产生横向重元素聚变推力将月球推离地月轨道、规避洛希极限危机。"
        "结构嵌入月壤岩石剖段，包含嵌壁双侧梯级坝体、中轴反应堆机体与联接梁、后段分段缓冲墙、"
        "正面十一座主次水平喷口，以及坝底凹入式点火控制堡垒与双扇滑轨操控区防护顶。",
    ),
    _spec(
        "navigator", "领航员国际空间站", "Navigator Space Station", "WE1 · WE2",
        "前后主环及两只舱环各有轮辐、承座和零位标记，沿固定桁轴作分组联试。转向、周期及检修机构为演示推演。",
        {"yaw": -29, "pitch": 15, "zoom": 1.12}, "part",
        (
            ("spine", "中央桁架", "Central Spine"),
            ("bowHub", "舰首对接舱", "Bow Docking Hub"),
            ("habRing", "前主环", "Forward habitat wheel"),
            ("secRing", "后主环", "Aft habitat wheel"),
            ("forwardModuleRing", "前舱环", "Forward module wheel"),
            ("aftModuleRing", "后舱环", "Aft module wheel"),
            ("arrays", "太阳翼与散热阵", "Solar & Radiator Arrays"),
            ("sternDrive", "推进燃料段", "Propulsion Module"),
            ("antenna", "深空通信桅杆", "Antenna Mast"),
        ),
        "工程3D线框档案：领航员国际空间站 (Navigator Space Station)",
        "《流浪地球》系列地球前方领航与火种计划轨道母站——领航员国际空间站。"
        "在地球远航前方承担轨道预警、通信中继与长期驻留任务，采用长轴中央桁架串联多组反向旋转离心重力轮环。"
        "由中央桁架与固定承座、舰首四向穿梭机对接舱、前后两座大型旋转居住主环与两座模块化舱环、"
        "太阳翼与热辐射散热阵、尾部推进燃料段及背部高增益深空抛物面通信桅杆构成。",
    ),
    _spec(
        "elevator", "太空电梯", "Space Elevator", "WE2",
        "三组缆束连接海上基座与轨道船坞。九台客货轿厢分道升降、交会、轮流在两端靠泊。",
        {"yaw": -22, "pitch": 10}, "y",
        (
            ("anchor", "环形承台与径向栈桥", "Annular caisson and access piers"),
            ("damperDeck", "水下阻尼舱与支承墩", "Submerged damper caissons"),
            ("towerPiers", "主塔斜墩与塔帽", "Battered pylons and cable heads"),
            ("launchBanks", "三组发射架与托臂", "Three launcher banks and support arms"),
            ("tether", "九轨滚轮导索", "Nine twin running guides"),
            ("boardingPier", "一号泊位与固定廊桥", "Berth 01 and outer boarding gallery"),
            ("boardingNose", "伸缩桥头与登厢门槛", "Telescoping gallery and threshold"),
            ("ark", "方舟建造船坞", "Ark construction dock"),
            ("upper4Dock", "四号上站 · 悬挂廊台与对位尺", "Berth 04 / suspended gallery and level gauge"),
            ("counterweight", "配重终端", "Counterweight"),
        ),
        "工程3D线框档案：太空电梯 (Space Elevator)",
        "《流浪地球2》地轨垂直超高速运载走廊——太空电梯连接赤道海面基座与地球同步轨道方舟建造船坞及顶部配重终端。"
        "采用三组高强度主缆束与九轨滚轮导索，驱动九台客货攀爬轿厢沿缆索分道升降、交会并直达同步轨道，"
        "承担方舟空间站与月面工程大规模人员物资运送。结构含环形海上承台、水下阻尼舱、主塔斜墩、"
        "发射架、海面一号泊位伸缩登厢廊桥、轨道端四号泊位双锁销桥板与货运小车。",
    ),
    _spec(
        "ark", "方舟空间站建造船坞", "Ark Station Construction Dock", "WE2 · 前期概设",
        "三束主缆贯穿固定环架。检修滑台沿近侧双轨把量头送入校验座，粗肩止于座口。",
        {"yaw": -24, "pitch": 29, "zoom": 1.08}, "y",
        (
            ("tetherCore", "贯通缆束", "Through-cables"),
            ("hub", "船坞中央支座", "Dock hub"),
            ("wheel", "固定同心环架", "Fixed dock girders"),
            ("cabinPort", "轿厢接收架", "Cabin receiving frames"),
            ("dockArms", "外伸作业栈桥", "Service gantries"),
            ("radiators", "外缘设备平台", "Equipment platforms"),
            ("testSocket", "栈桥端部校验座（推演）", "Berth-end proving socket"),
            ("shuttle", "轨上检修滑台（推演）", "Service trolley study"),
        ),
        "工程3D线框档案：方舟空间站建造船坞 (Ark Station Construction Dock)",
        "《流浪地球2》同步轨道大型装配与总装平台——方舟空间站建造船坞套设于太空电梯三束主缆之上，"
        "用于在轨拼装方舟空间站大型环段并接收下方电梯轿厢运抵的结构件与人员。"
        "主体由贯通缆束通道、船坞中央支座、三圈开放格构固定同心环架、三向轿厢接收架、"
        "四座外伸双轨作业栈桥、外缘设备平台以及轨上往返检修滑台与端部喇叭校验座组成。",
    ),
    _spec(
        "quantum550w", "MOSS 悬挂终端", "MOSS Overhead Terminal", "WE2",
        "550W 悬挂观察终端，偏置吊臂承托机头，正面配主镜与独立指示灯。",
        {"yaw": -25, "pitch": -8}, "part",
        (
            ("track", "吊轨与安装座", "Overhead track"),
            ("slide", "滑槽与回转轴承", "Guideway and slew bearing"),
            ("hanger", "偏置悬臂", "Offset suspension arm"),
            ("bearings", "铰链与检修缝", "Hinges and access seams"),
            ("housing", "灰白分段机壳", "Segmented housing"),
            ("service", "检修盖与侧面进气口", "Access covers and vents"),
            ("trim", "铭牌与镜圈", "Engraving and optical collars"),
            ("opticalBed", "水滴形光学座", "Teardrop optical carrier"),
            ("pilotCase", "左侧指示灯壳", "Projecting indicator housing"),
            ("glass", "镜面与灯罩", "Optical glass"),
            ("lensCoating", "主镜镀膜", "Red optical coating"),
            ("emitter", "主眼与左侧灯芯", "Eye and indicator emitters"),
        ),
        "工程3D线框档案：MOSS 悬挂终端 (550W Overhead Terminal)",
        "《流浪地球2》550W 智能量子计算机 MOSS 标志性顶轨悬挂观察终端（单眼摄像头终端本体）。"
        "通过舱顶直线吊轨滑槽、回转轴承与 M-01 偏置悬臂吊臂承托机身，实现方位偏转与机头俯仰跟踪注视。"
        "机体采用灰白陶瓷感分段机壳与 H05/550W 铭牌检修盖，正面嵌有水滴形黑色光学座、"
        "红色镀膜光学主镜单眼发射器以及左侧独立突出式三灯芯红色状态指示灯壳。",
    ),
    _spec(
        "carrier", "箱式运载车", "Box Transporter", "WE1 · 箱式概设",
        "偏置驾驶位、低牵引颈、前额悬伸的三轴箱体。",
        {"yaw": 43, "pitch": 7, "zoom": 1.74}, "part",
        (
            ("chassis", "双车架与轴桥", "Frames and axle bridges"),
            ("coupling", "牵引耳座与横销", "Drawbar clevis and pin"),
            ("guards", "轮上护板与挡泥帘", "Wheel guards and mud flaps"),
            ("wheels", "越野轮胎与肩部胎纹", "Tyres and shoulder tread"),
            ("hubs", "轮毂与螺栓圈", "Wheel centres"),
            ("power", "牵引车动力舱", "Tractor power pack"),
            ("exhaust", "散热器与风机", "Radiator and cooling fans"),
            ("cab", "偏置驾驶舱与双颊护壳", "Offset driving cab and cheek guards"),
            ("cockpit", "驾驶座与球形操纵器", "Crew seat and spherical controller"),
            ("cargo", "货厢外皮与悬挑额帽", "Cargo shell and cantilevered hood"),
            ("cargoBolsters", "承台边梁与过管斜腹", "Bolster girders and ported knees"),
            ("cargoEquipment", "轴间滤筒、阀箱与储筒", "Filter, valve chest and reservoir"),
            ("doors", "尾门与铰链", "Rear doors and hinges"),
            ("latches", "双锁杆与偏心锁舌", "Cam-lock rods and handles"),
        ),
        "工程3D线框档案：箱式运载车 (Box Transporter)",
        "《流浪地球》系列极寒地表重型工程运输车——五轴铰接式箱式运载卡车（运载车）。"
        "前部双轴牵引车采用非对称偏置装甲驾驶舱、内凹前挡窗、球形操纵杆与大功率双侧风机散热动力舱，"
        "经低位牵引耳座横销衔接后部三轴悬挑额帽货厢。配置重型肩纹越野轮胎、厢底承台边梁与滤筒阀箱管路、"
        "以及对开式后尾门与双锁杆偏心锁舌装卸机构，适配冰原矿石与火石重装运输。",
    ),
    _spec(
        "earth", "地球", "Earth", "天体观测",
        "东经 95° 赤道样点随海岸穿过固定晨昏线。日向箭头与表面光照共用同一方向。",
        {"yaw": -16, "pitch": 14}, "y",
        (
            ("globe", "地球经纬球体", "Graticule sphere"),
            ("land", "全球陆地海岸线", "Continental shorelines"),
            ("equator", "赤道基准", "Equatorial datum"),
            ("sample", "赤道样点 · 东经 95°", "Equator sample · 95° E"),
            ("axis", "自转轴", "Rotation axis"),
            ("ecliptic", "黄道参考面", "Ecliptic reference"),
            ("terminator", "固定晨昏线与日向标", "Terminator and sunward index"),
        ),
        "工程3D线框档案：地球天体观测模型 (Earth Graticule Globe)",
        "行星态势监测与天体姿态观测参考球体——地球三维经纬线框模型。"
        "按 23.4° 黄赤交角倾斜自转轴，完整绘制全球大洲陆地海岸线、赤道基准圈与黄道参考面刻度，"
        "并叠加固定晨昏分界线、太阳日向指示箭头与东经 95° 赤道观测样点，用于直观校验地球昼夜交替、自转周期与轨道光照姿态。",
    ),
    _spec(
        "moon", "月球", "Moon", "天体观测 · WE2 站址",
        "月面推扫演示。沿镜筒找到贴地的成像幅线，跟至坎帕努斯环形山。",
        {"yaw": 3, "pitch": -15}, "y",
        (
            ("globe", "月面高地", "Lunar highlands"),
            ("maria", "月海盆地", "Mare basins"),
            ("relief", "坑壁与中央峰", "Terraced crater rims"),
            ("engines", "坎帕努斯基地定位", "Campanus site locator"),
            ("orbit", "测绘轨道", "Survey orbit"),
            ("mapper", "月面测绘器", "Mapping orbiter"),
            ("swath", "瞬时幅线与近期条带", "Line footprint and recent strip"),
        ),
        "工程3D线框档案：月球与绕月推扫测绘模型 (Moon Survey Globe)",
        "《流浪地球2》月球基地选址与极轨绕月测绘扫描三维线框模型。"
        "精细还原月面高地、雨海澄海等月海盆地及第谷、哥白尼、坎帕努斯等典型环形山阶梯坑壁与中央峰，"
        "在西经 27.90°、南纬 28.04° 标注逐月一号发动机坎帕努斯基地站址，并配有极轨月面测绘器沿轨道运行、"
        "向下投射瞬时光学推扫成像幅线与近期连续采样条带。",
    ),
    _spec(
        "dish", "北弧深空天线", "North Arc Antenna", "原创扩展",
        "拼片碟面与轴后配重共用耳轴。对照固定扇尺，看方位归零后的两个仰角。",
        {"yaw": -67, "pitch": 13}, "part",
        (
            ("foundation", "环轨基座", "Track Foundation"),
            ("turntable", "方位转台", "Azimuth Turntable"),
            ("yoke", "俯仰轴座", "Elevation Yoke"),
            ("balance", "配重与耳轴指针", "Counterweights and Index"),
            ("backframe", "碟背承力桁架", "Reflector Backup Truss"),
            ("reflector", "抛物反射面", "Parabolic Reflector"),
            ("feed", "馈源与撑杆", "Feed and Quadripod"),
        ),
        "工程3D线框档案：北弧深空天线 (North Arc Deep-Space Antenna)",
        "深空测控通信与射电遥测地面站——北弧大型双轴跟踪抛物面天线。"
        "用于深空航天器遥测链路捕获、高增益微波信号收发与地月星际中继通信。"
        "结构由三点式固定环轨基座、360° 方位转台、带刻度扇尺的双立柱俯仰轴座、轴后夹板配重与耳轴指针、"
        "辐射状碟背承力桁架、二十四瓣双曲拼片抛物面反射锅及四撑杆中心馈源舱组成。",
    ),
    _spec(
        "manipulator", "轨道检修机械臂", "Orbital Service Arm", "原创扩展",
        "腕侧观察头对准校验芯棒。看掌盘相对相机滚转，再看三指与校准面之间的间隙。",
        {"yaw": -24, "pitch": 18, "zoom": 1.10}, "part",
        (
            ("base", "安装基盘", "Mounting Foot"),
            ("shoulder", "肩部回转轴", "Shoulder Joint"),
            ("upperArm", "上臂承力梁", "Upper Boom"),
            ("elbow", "肘部铰轴", "Elbow Bearing"),
            ("forearm", "前臂伸出梁", "Forearm"),
            ("wrist", "腕部滚转头", "Roll Wrist"),
            ("grapple", "三指抓具", "Three-Jaw Grapple"),
            ("mandrel", "掌盘校准芯棒", "Palm-mounted gauge mandrel"),
        ),
        "工程3D线框档案：轨道检修机械臂 (Orbital Service Arm)",
        "空间站舱外自动化维护与载荷捕获机器人——多自由度轨道检修机械臂。"
        "执行在轨模块抓捕对接、舱外巡检维修与精密对准任务。"
        "结构由六螺栓安装基盘、肩部回转轴、减重开槽上臂承力箱梁、肘部铰轴、前臂伸出梁、"
        "配固定视觉监控相机的腕部滚转头、三指弧形联动抓具（末端执行器）及六棱掌盘校准芯棒组成。",
    ),
    _spec(
        "solarWing", "折展式太阳翼", "Deployable Solar Array", "原创扩展",
        "叉形驱动头跨接两端根铰。内外翼摊平后，止挡桥和抵接垫一起随翼面转动。",
        {"yaw": -22, "pitch": 30, "zoom": 1.07}, "part",
        (
            ("bus", "星体设备舱", "Equipment Bus"),
            ("drive", "双翼驱动座", "Array Drive"),
            ("portInner", "左内翼板", "Port Inner Leaf"),
            ("portOuter", "左外翼板", "Port Outer Leaf"),
            ("portBridge", "左翼止挡叉桥", "Port Stop Bridge"),
            ("portPad", "左翼耐磨垫", "Port Wear Pad"),
            ("starboardInner", "右内翼板", "Starboard Inner Leaf"),
            ("starboardOuter", "右外翼板", "Starboard Outer Leaf"),
            ("starboardBridge", "右翼止挡叉桥", "Starboard Stop Bridge"),
            ("starboardPad", "右翼耐磨垫", "Starboard Wear Pad"),
        ),
        "工程3D线框档案：折展式太阳翼 (Deployable Solar Array)",
        "航天器在轨发电与对日定向能源机构——双翼四扇铰接折展式太阳翼（光伏电池帆板）。"
        "发射阶段折叠收纳，入轨后沿横轴展开摊平并由双翼驱动机构持续对日校姿发电。"
        "结构包含中心八棱星体设备舱、双翼对日驱动座与叉形根铰载体、左右对称四块独立光伏毯内外翼板、"
        "背面汇流接线盒、以及翼缝处的银灰止挡叉桥与外翼展开限位耐磨抵接垫。",
    ),
)

WIREFRAME_BY_ID: dict[str, dict[str, Any]] = {item["id"]: item for item in WIREFRAME_CATALOG}


def _public_entry(spec: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": spec["id"], "zh": spec["zh"], "en": spec["en"],
        "film": spec["film"], "note": spec["note"],
        "view": dict(spec["view"]), "buildOrder": spec["buildOrder"],
        "parts": [dict(p) for p in spec["parts"]],
    }


def list_wireframe_catalog() -> list[dict[str, Any]]:
    """Return the read-only public 12-model wireframe catalog for /api/wireframes."""
    return [_public_entry(spec) for spec in WIREFRAME_CATALOG]


def get_wireframe_spec(wf_id: str) -> dict[str, Any] | None:
    spec = WIREFRAME_BY_ID.get(str(wf_id or "").strip())
    return _public_entry(spec) if spec is not None else None


def _build_seed_document(spec: dict[str, Any]) -> tuple[str, str]:
    title = str(spec["doc_title"]).strip()[:120]
    parts_desc = "；".join(f"{p['zh']}({p['en']})" for p in spec["parts"])
    content = (
        f"{spec['doc_content']}\n"
        f"编号：{spec['id']} | 影片/分类：{spec['film']} | 观测要点：{spec['note']}\n"
        f"核心部件清单：{parts_desc}。"
    )[:4000]
    return title, content


def _content_digest(title: str, content: str, pointer_ref: str) -> str:
    return hashlib.sha256(f"{title}\x1f{content}\x1f{pointer_ref}".encode("utf-8")).hexdigest()


def seed_wireframe_knowledge(sag) -> dict[str, int]:
    """Idempotently seed all 12 engineering wireframe dossiers into SAG as public 'wireframe' events."""
    if sag is None:
        return {"seeded": 0, "skipped": 0, "total": len(WIREFRAME_CATALOG)}
    want_neural = bool(getattr(sag, "_vec_ready", False) and _resolve_bge_dir() is not None)
    existing_map: dict[str, tuple[str, str]] = {}
    with sag._lock:
        rows = sag.db.execute(
            """SELECT source_ref, title, content, pointer_ref, embed_model
               FROM sag_events
               WHERE COALESCE(owner_code, 'MOSS')='MOSS'
                 AND source=?
                 AND chunk_idx=-1
                 AND source_ref LIKE 'wireframe:%'
                 AND COALESCE(valid_to, '')=''
                 AND COALESCE(asserted_to, '')=''""",
            (WIREFRAME_SAG_SOURCE,),
        ).fetchall()
    for sref, r_title, r_content, r_ptr, r_model in rows:
        existing_map[str(sref)] = (
            _content_digest(str(r_title or ""), str(r_content or ""), str(r_ptr or "")),
            str(r_model or ""),
        )

    seeded = 0
    skipped = 0
    for spec in WIREFRAME_CATALOG:
        ref = f"{WIREFRAME_PREFIX}{spec['id']}"
        title, content = _build_seed_document(spec)
        digest = _content_digest(title, content, ref)
        prev = existing_map.get(ref)
        if prev is not None and prev[0] == digest and (not want_neural or prev[1] == NEURAL_MODEL):
            skipped += 1
            continue
        sag.upsert_event(
            content=content, title=title, source=WIREFRAME_SAG_SOURCE, source_ref=ref,
            importance=1.0, pointer_ref=ref, owner_code="MOSS",
        )
        seeded += 1
    return {"seeded": seeded, "skipped": skipped, "total": len(WIREFRAME_CATALOG)}


def extract_wireframes_from_sag_hits(
    hits: Iterable[dict[str, Any]] | None,
    *,
    explicit: bool = False,
    min_score: float | None = None,
    max_items: int = 3,
) -> list[dict[str, Any]]:
    """Extract structured turn.wireframes payloads solely from SAG pointer_ref/source_ref metadata."""
    if not hits:
        return []
    threshold = (
        float(min_score)
        if min_score is not None
        else (EXPLICIT_SEARCH_MIN_SCORE if explicit else AUTO_RECALL_MIN_SCORE)
    )
    # Preserve SAG reranker ordering (first appearance is highest reranked relevance).
    ordered: list[tuple[float, dict[str, Any]]] = []
    seen_ids: set[str] = set()
    for hit in hits:
        if not isinstance(hit, dict) or hit.get("hop") or hit.get("via_entities"):
            continue
        ref = str(hit.get("pointer_ref") or hit.get("source_ref") or "").strip()
        if not ref.startswith(WIREFRAME_PREFIX):
            continue
        wf_id = ref[len(WIREFRAME_PREFIX):].strip()
        if wf_id in seen_ids:
            continue
        spec = WIREFRAME_BY_ID.get(wf_id)
        if spec is None:
            continue
        score = float(hit.get("score") or 0.0)
        if score < threshold:
            continue
        seen_ids.add(wf_id)
        payload = _public_entry(spec)
        payload["score"] = round(score, 3)
        payload["hit_title"] = str(hit.get("title") or spec["zh"])
        ordered.append((score, payload))

    if not ordered:
        return []
    top_score = ordered[0][0]
    out: list[dict[str, Any]] = []
    for idx, (sc, item) in enumerate(ordered):
        if not explicit and idx > 0 and sc < (top_score - AUTO_RECALL_RUNNER_UP_MARGIN):
            continue
        out.append(item)
        if len(out) >= max(1, int(max_items)):
            break
    return out


def merge_wireframe_items(
    existing: list[dict[str, Any]] | None,
    incoming: list[dict[str, Any]] | None,
    *,
    max_items: int = 3,
) -> list[dict[str, Any]]:
    """Merge existing and newly extracted wireframe payloads by id, preserving incoming reranked order."""
    out: list[dict[str, Any]] = []
    by_id: dict[str, int] = {}
    for seq in (incoming or (), existing or ()):
        for item in seq:
            if not isinstance(item, dict):
                continue
            wf_id = str(item.get("id") or "").strip()
            if not wf_id or wf_id not in WIREFRAME_BY_ID:
                continue
            if wf_id in by_id:
                idx = by_id[wf_id]
                if float(item.get("score") or 0.0) > float(out[idx].get("score") or 0.0):
                    out[idx] = dict(item)
            else:
                by_id[wf_id] = len(out)
                out.append(dict(item))
    out.sort(key=lambda it: float(it.get("score") or 0.0), reverse=True)
    return out[: max(1, int(max_items))]
