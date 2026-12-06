export const studyOrder = ['quantum550w','engine','lunarEngine','carrier','elevator','ark','earth','moon','dish','manipulator','solarWing','navigator'];
export const reviews = {
  quantum550w: [8.0,'主镜的红芯与左灯分开，吊臂和外壳由可见边勾出。后盖挡住远侧镜圈；接近正侧视时，吊臂会遮住一部分机头。'],
  engine: [8.5,'低侧视可沿瓣缘读出亮芯被遮住的位置；俯看时孔底及暗隔脊分开。光色、震波间距与瓣角的联动为展示推演。'],
  lunarEngine: [8.2,'双扇退开后，下沉舱的座席与侧壁先后显出。门盖闭合时遮住舱内。坝肩地形只画近坝一段。'],
  carrier: [8.7,'正侧看滤筒和阀箱收在两轮的间隙里，斜侧可循双管找到腹板通孔和带抱箍的储筒。厢底轮廓取自概设，设备用途及走管为演示设计。'],
  elevator: [9.1,'近看前后轮依次驶过门槛，后胎和车尾完全进入固定站台才关门。小车留站，下一班接回；九厢全景接着同一时刻运行。器材箱、轮道和联锁班次为演示设计。'],
  ark: [8.4,'端座半剖能从侧面检查细端入口、粗肩止步及座底余隙。滑台和校验座按本例设计。'],
  earth: [8.7,'东经 95° 的赤道样点经过固定晨昏线时，海陆同时进入夜色。光照方向和时钟取演示值，海岸采用小比例尺。'],
  moon: [8.5,'沿镜筒两侧的视线可找到坑底正在成像的窄幅，背面观测器被月面遮住。地形深度和成像幅宽都做了放大。'],
  dish: [8.8,'同一方位下，高低两档能看清指针从一处刻线摆向另一处，轴后配重随碟面一同俯仰。扇尺保留刻线，未标定角值。'],
  manipulator: [8.7,'腕侧镜头提供固定参照，可看清掌盘正反滚转和指腹贴住芯棒。这里校验接触位置，抓持力与载荷未模拟。'],
  solarWing: [8.7,'外翼伸直时，耐磨垫从叉桥下方贴到止挡。翻到背面可循引线找到接线盒。止挡仅示抵接，演示未加入锁销。'],
  navigator: [8.0,'对着固定桁轴能逐个追踪四组轮辐，端视时前后环会互相遮挡。各环的方向和周期取自本次联试编排。'],
  navigatorRing: [8.9,'壳板开口、横肋、耳板销轴与沿轨小车都有固定参照。背面检查小车还需转回检修口。'],
};
// Fixed observation points in model coordinates. Keeping the viewpoint anchored
// makes travelling cars and rotating drives readable against the stationary frame.
export const closeups = {
  quantum550w: ['主镜与指示灯',[-.53,4.58,3.25],4.1,-12,-3],
  engine: ['喷口工作近景',[0,10.35,0],4.45,-18,27],
  lunarEngine: ['防护顶近景',[0,1.50,6.0],3.7,-16,21],
  carrier: ['后门近景',[-14.4,5,0],6.8,-115,10],
  elevator: ['轿厢全行程',[0,23.5,.3],18.4,-15,4],
  ark: ['量头近景',[-10.55,-1.65,10.55],3.3,24,13],
  earth: ['日落样点',[2.9,1.2,9.35],4.5,8,9],
  moon: ['月面成像幅',[-2.5,-2.85,4.8],2.6,9,-18],
  dish: ['耳轴读角',[-2.45,5.18,-.47],2.72,-87,5],
  manipulator: ['腕爪校验',[8.2,7.9,0],3.7,27,12],
  solarWing: ['根部叉架',[1.45,0,.4],3.8,-30,25],
  navigator: ['四环近景',[-3.6,0,0],11.9,28,12],
};
export const detailViews={
  engine:{
    throat:['俯看孔阵',[0,8.85,0],3.85,-18,71],
    plume:['侧看震波',[0,10.9,0],4.6,-18,8],
  },
  elevator:{
    panorama:['九厢联运全景',[0,26.5,0],{width:34,height:63,orthographic:true},-48,7],
    upperDock:['四号厢上站',[-10.99,37.48,1.24],{width:7.1,height:4.5},-84,18],
    cargo:['货运接驳',[-12.18,37.65,1.23],{width:6.3,height:4.8},-70,46],
    threshold:['车轮过槛',[-10.80,37.54,1.50],{width:2.25,height:1.45},-17,10],
    station:['海上基座',[0,6.1,0],{width:31.8,height:23.4},8,18],
    berth:['一号接驳',[-4.1,9.28,4.88],{width:8.6,height:5.9},-57,11],
    ride:['随一号厢',[-3.4,9.34,2.25],{width:8.8,height:6.0,follow:'cabin1'},-36,9],
    guides:['导轮交会',[0,23.5,2.0],{width:13.8,height:5.6},166,7],
  },
  ark:{
    socket:['端座半剖',[-11.1,-1.35,11.1],1.72,43,8,
      {part:'testSocket',normal:[Math.SQRT1_2,0,Math.SQRT1_2],offset:0}],
  },
  solarWing:{
    stop:['叶间止挡',[8,.15,0],2,-14,8],
  },
  carrier:{
    underframe:['厢底斜侧',[-7.20,2.97,1.72],{width:15.7,height:7.0},38,3],
    underframeSide:['厢底正侧',[-7.15,2.97,1.72],{width:17.1,height:7.5,orthographic:true},0,0],
    cab:['驾驶舱',[10.9,4.25,0],5.4,48,9],
    coupling:['牵引颈',[1.1,2.2,0],3.6,12,21],
    bench:['轮组台架',[8,1.25,2.55],3.7,19,9],
  },
};

const chan=['第一部界面复绘 · Richard Chan','https://www.behance.net/gallery/93931179/The-Wandering-Earth-FUI-design/'];
const lift=['片方美术设定','https://www.gcores.com/articles/161691'];
const lunar=['月球与空间站设定','https://www.gcores.com/articles/161729'];
const nav=['领航员模型','https://www.1999.co.jp/eng/10667074'];
export const sources={
  quantum550w:['二代道具 · 悬挂终端','正面主镜、左侧独立灯盒与偏置吊臂参照道具设计。转头角度和节拍用于观察关节。',
    ['道具设计图','https://www.10100.com/article/97284782'],['授权模型','https://www.gcores.com/products/927']],
  engine:['二代美设 · 加蓬一号试验机','孔底、径向厚隔脊和带肋内壁参考喷口概设。波胞外形参考纹影观察，亮度、色彩和运行时长为本例设计。',
    ['喷口概设 · 李文星','https://liwenxing.artstation.com/projects/49v6J1'],['片方喷口结构说明','https://www.gcores.com/articles/161729'],['喷流纹影 · 图 23','https://www.mdpi.com/2311-5521/10/9/243'],['加蓬基地 · 徐建','https://cinehello.com/stream/147729']],
  lunarEngine:['二代美设 · 逐月一号','沿月表切向布置。正面十一道主次喷口，后段连至缓冲墙。截取环形山内壁一段来读坝口。',lunar,
    ['概设 · 李文星','https://liwenxing.artstation.com/projects/Al4yPV']],
  carrier:['一代概设与 FUI · 箱式车','五轴排列取自界面图版。偏置车头、货厢悬挑和轮上深色设备带参照箱式概设。滤筒、阀箱、抱箍和走管均按展示空间推演。',chan,
    ['箱式运载车概设 · 李志远','https://lizhiyuan914.artstation.com/projects/oOdQgJ'],
    ['概设图版 · 箱式与斗式','https://www.bilibili.com/opus/953497334049669128']],
  elevator:['二代美设 · 海上电梯','片方设定有九部轿厢、216 根缆绳、三座主塔和分属三组的十二座发射塔。全景将九厢编入 A、B、C 三束，独立车道、缆股分配和班次按展示设计。',lift,
    ['太空电梯概设 · Matthew Bellamy','https://mattabellamy.artstation.com/projects/39oY6A']],
  ark:['二代前期概设 · 建造船坞','环形船坞与太空电梯在同一轴线上。固定环架取自概设，单个检修滑台与行程为演示推演。',
    ['SIGNE · 方舟建造船坞','https://signe.artstation.com/projects/klV56l']],
  earth:['天体观测 · 地球','海岸来自简化陆地数据，地轴倾角约 23.4°。自转时长缩短以便直接观察。',['陆地数据','https://www.naturalearthdata.com/downloads/110m-physical-vectors/110m-land/'],['NASA 地球资料','https://science.nasa.gov/earth/facts/']],
  moon:['天体观测 · 逐月基地定位','标记取环形山中心。片方给出坎帕努斯一号试验基地，未定位的另外两台未标入。坑宽和坑壁起伏为可读性放大。',
    ['USGS · 坎帕努斯','https://planetarynames.wr.usgs.gov/Feature/989'],lunar],
  dish:['原创机构 · 双轴天线','参照深空网天线的方位轴、俯仰轴与反射面安装关系。支座和运动范围为本例设计。',['NASA · DSS-34','https://www.cdscc.nasa.gov/pages/Antennas/dss34.html']],
  manipulator:['原创机构 · 检修机械臂','肩、肘、腕串联。本站采用三指抓具，加拿大臂的末端采用绳索锁定，两者的抓取机构不同。',['加拿大航天局 · Canadarm2','https://www.asc-csa.gc.ca/eng/iss/canadarm2/about.asp']],
  solarWing:['原创机构 · 折展太阳翼','参考铰接刚性翼板和展开后的对日转轴。双翼各两片、跟踪节拍为演示取值。',['ESA · MetOp 电源系统','https://www.esa.int/articles/about-us/directorates/earth-observation-programmes/meteorological-missions/metop/service-module-electrical-power']],
  navigator:['空间站美术设计 · 旋转环','制作图给出旋转环背面的轨道和舱段。四环联试中，两道大环每圈 30 秒，两道小环每圈 24 秒，每对反向。方向、周期和局部检修车按本演示编排。',['旋转环与背轨 · 制作设计','https://utopieselective.artstation.com/projects/Qz96yd'],chan,nav],
  navigatorRing:['原创机构 · 居住环段近检','环段位置可回到整站查找。剖开的壳板、销轴、小车和弧轨按检视功能设计。',nav],
};
