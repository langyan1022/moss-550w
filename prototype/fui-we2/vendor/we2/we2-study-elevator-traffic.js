import {shuttlePosition} from './we2-wire.js';
import {upperDockCycle,upperDockState} from './we2-study-elevator-upper-cycle.js';
export {upperDockCycle,upperDockState};

// Demonstration seconds. Each row is a round trip, the clock at the first
// frame measured from the lower stop, and the full dwell at either landing.
// Cars 01–02 meet at the guide witness. Their different dwells separate
// their departure bells even though each returns to its berth after 14 s.
const timetable=[
  [14,     0,    1.26],
  [14,     7,    1.88],
  [18.6,    .20, 2.24],
  null, // Car 04 runs the longer orbital boarding cycle.
  [15.8,  13.68, 2.02],
  [18.6,  11.57, 2.86],
  [14,     9.65, 1.76],
  [15.8,   3.22, 2.18],
  [18.6,  14.10, 2.64]
];

export function elevatorRoutes() {
  const bottom=9.3, top=37.7, halfTravel=(top-bottom)/2;
  return timetable.map((slot,index)=>{
    const number=index+1,part='cabin'+number;
    const route={part,number,bundle:index%3+1,lane:Math.floor(index/3)+1};
    if(!slot) return {...route,origin:upperDockState(0).height,
      travel:{parts:[part],kind:'slide',axis:'y',amount:halfTravel,period:upperDockCycle.period,profile:'upperTravel'}};
    const [period,start,dwellSeconds]=slot;
    const phase=(start/period+.75)%1,dwell=dwellSeconds/(2*period);
    const origin=bottom+halfTravel*(1+shuttlePosition(phase,dwell));
    return {...route,origin,
      travel:{parts:[part],kind:'slide',axis:'y',amount:halfTravel,period,phase,dwell}};
  });
}

export const elevatorBoarding={start:13.17,seated:14,end:14.62};
export const elevatorCheckpoints=[
  {seconds:3.5,label:'一号上穿交会'},
  {seconds:7,label:'一、二号两端停靠'},
  {seconds:10.9,label:'二号上穿'},
  {seconds:elevatorBoarding.seated,label:'接桥开门'},
  {seconds:elevatorBoarding.end,label:'退桥待发'},
  {seconds:27.896078,label:'A束 · 04 与 07 交会'}
];
