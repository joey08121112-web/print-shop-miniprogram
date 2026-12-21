// 云函数：getShopStatus
// 读取全店营业状态 + 各打印点公开信息（名称、取件地点小字、独立营业状态）。
// 仅返回公开字段，不暴露任何内部负责人备注或凭证信息。
const cloud = require('wx-server-sdk');
const Stations = require('./stations');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event, context) => {
  let globalOpen = true;
  let stations = Stations.publicStations(null);
  try {
    const [shopRes, rawStations] = await Promise.all([
      db.collection('settings').doc('shop').get().catch(() => null),
      Stations.readStations(db).catch(() => Stations.normalizeStationsConfig(null))
    ]);
    const enrichedStations = await Stations.enrichStationsWithManagers(db, rawStations).catch(() => rawStations);
    globalOpen = shopRes && shopRes.data ? shopRes.data.open !== false : true;
    stations = Stations.publicStations(enrichedStations).map(s => ({
      ...s,
      open: globalOpen && s.open !== false
    }));
  } catch (err) {
    globalOpen = true;
    stations = Stations.publicStations(null);
  }
  const anyStationOpen = stations.some(s => s.open !== false);
  return {
    code: 0,
    open: globalOpen && anyStationOpen,
    globalOpen,
    stations
  };
};
