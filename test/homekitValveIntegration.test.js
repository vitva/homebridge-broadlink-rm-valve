const { expect } = require('chai');
const hap = require('@homebridge/hap-nodejs');
const { setup } = require('./helpers/setup');

const writeCharacteristic = (characteristic, value) => new Promise((resolve, reject) => {
  characteristic.setValue(value, error => error ? reject(error) : resolve());
});

const getValve = async (config = {}) => {
  const { platform, device } = setup({
    hideLearnButton: true,
    hideScanFrequencyButton: true,
    accessories: [{
      type: 'valve',
      name: 'HAP integration valve',
      persistState: false,
      data: { open: 'AABB', close: 'CCDD' },
      ...config
    }]
  });
  const accessories = await new Promise((resolve, reject) => {
    platform.accessories(resolve).catch(reject);
  });
  return { accessory: accessories[0], device };
};

describe('real HAP-NodeJS Valve integration', () => {
  it('publishes the HomeKit Valve service and exposes readable/writable characteristics', async () => {
    const { accessory, device } = await getValve();
    const service = accessory.getServices().find(item => item.UUID === hap.Service.Valve.UUID);

    expect(service).to.exist;
    const active = service.getCharacteristic(hap.Characteristic.Active);
    const inUse = service.getCharacteristic(hap.Characteristic.InUse);
    const valveType = service.getCharacteristic(hap.Characteristic.ValveType);
    const duration = service.getCharacteristic(hap.Characteristic.SetDuration);
    const remaining = service.getCharacteristic(hap.Characteristic.RemainingDuration);

    expect(active).to.exist;
    expect(inUse).to.exist;
    expect(valveType.value).to.equal(hap.Characteristic.ValveType.WATER_FAUCET);
    expect(duration.value).to.equal(0);
    expect(remaining.value).to.equal(0);

    await writeCharacteristic(active, hap.Characteristic.Active.ACTIVE);
    expect(device.sentHexCodes).to.deep.equal(['AABB']);
    expect(await active.handleGetRequest()).to.equal(hap.Characteristic.Active.ACTIVE);
    expect(await inUse.handleGetRequest()).to.equal(hap.Characteristic.InUse.IN_USE);

    await writeCharacteristic(active, hap.Characteristic.Active.INACTIVE);
    expect(device.sentHexCodes).to.deep.equal(['AABB', 'CCDD']);
    expect(await active.handleGetRequest()).to.equal(hap.Characteristic.Active.INACTIVE);
    expect(await inUse.handleGetRequest()).to.equal(hap.Characteristic.InUse.NOT_IN_USE);
  });

  it('runs the configured “Насос” testMode valve through real HAP writes without any RM traffic', async () => {
    const { platform, device } = setup({
      hideLearnButton: true,
      hideScanFrequencyButton: true,
      accessories: [{
        type: 'valve',
        name: 'Насос',
        testMode: true,
        persistState: false
      }]
    });
    const accessories = await new Promise((resolve, reject) => {
      platform.accessories(resolve).catch(reject);
    });
    const valve = accessories[0];
    const service = valve.getServices().find(item => item.UUID === hap.Service.Valve.UUID);
    const active = service.getCharacteristic(hap.Characteristic.Active);

    require('../helpers/getDevice').resetDevices();
    await writeCharacteristic(active, hap.Characteristic.Active.ACTIVE);
    await writeCharacteristic(active, hap.Characteristic.Active.INACTIVE);

    expect(device.sentHexCodes).to.deep.equal([]);
    expect(await active.handleGetRequest()).to.equal(hap.Characteristic.Active.INACTIVE);
    expect(await service.getCharacteristic(hap.Characteristic.InUse).handleGetRequest())
      .to.equal(hap.Characteristic.InUse.NOT_IN_USE);
  });

  it('passes Broadlink transmission errors back through the HAP write and recovers for the next command', async () => {
    const { accessory, device } = await getValve();
    const active = accessory.serviceManager.getCharacteristic(hap.Characteristic.Active);
    const originalSendData = device.sendData;
    const failure = new Error('simulated RM transport outage');

    await writeCharacteristic(active, hap.Characteristic.Active.ACTIVE);
    expect(device.sentHexCodes).to.deep.equal(['AABB']);

    device.sendData = async () => { throw failure; };
    let receivedError;
    try {
      await writeCharacteristic(active, hap.Characteristic.Active.INACTIVE);
    } catch (error) {
      receivedError = error;
    }

    expect(receivedError).to.equal(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    expect(accessory.state.active).to.equal(hap.Characteristic.Active.ACTIVE);
    expect(accessory.state.inUse).to.equal(hap.Characteristic.InUse.IN_USE);
    expect(await active.handleGetRequest()).to.equal(hap.Characteristic.Active.ACTIVE);

    device.sendData = originalSendData;
    await writeCharacteristic(active, hap.Characteristic.Active.INACTIVE);

    expect(device.sentHexCodes).to.deep.equal(['AABB', 'CCDD']);
    expect(accessory.state.active).to.equal(hap.Characteristic.Active.INACTIVE);
    expect(accessory.state.inUse).to.equal(hap.Characteristic.InUse.NOT_IN_USE);
  });

  it('serializes a burst of 100 concurrent HomeKit open/close writes without reordering commands', async () => {
    const { accessory, device } = await getValve();
    const active = accessory.serviceManager.getCharacteristic(hap.Characteristic.Active);
    const writes = Array.from({ length: 100 }, (_, index) =>
      writeCharacteristic(
        active,
        index % 2 === 0 ? hap.Characteristic.Active.ACTIVE : hap.Characteristic.Active.INACTIVE
      )
    );

    await Promise.all(writes);

    const expected = Array.from({ length: 100 }, (_, index) => index % 2 === 0 ? 'AABB' : 'CCDD');
    expect(device.sentHexCodes).to.deep.equal(expected);
    expect(accessory.state.active).to.equal(hap.Characteristic.Active.INACTIVE);
    expect(accessory.state.inUse).to.equal(hap.Characteristic.InUse.NOT_IN_USE);
  });

  it('does not report the valve closed when the automatic close transmission fails', async () => {
    const { accessory, device } = await getValve();
    const active = accessory.serviceManager.getCharacteristic(hap.Characteristic.Active);
    const duration = accessory.serviceManager.getCharacteristic(hap.Characteristic.SetDuration);
    const originalSendData = device.sendData;

    await writeCharacteristic(duration, 1);
    await writeCharacteristic(active, hap.Characteristic.Active.ACTIVE);
    device.sendData = async (buffer, logLevel, hexCode) => {
      if (hexCode === 'CCDD') {
        throw new Error('simulated automatic close transport failure');
      }
      return originalSendData.call(device, buffer, logLevel, hexCode);
    };

    await new Promise(resolve => setTimeout(resolve, 1200));

    expect(accessory.state.active).to.equal(hap.Characteristic.Active.ACTIVE);
    expect(accessory.state.inUse).to.equal(hap.Characteristic.InUse.IN_USE);
    expect(await active.handleGetRequest()).to.equal(hap.Characteristic.Active.ACTIVE);
    expect(device.sentHexCodes).to.deep.equal(['AABB']);
    expect(accessory.closeTimer).to.equal(null);
  });

  it('restores persisted Active/InUse state after accessory reconstruction without resending by default', async () => {
    const { platform, device } = setup({
      hideLearnButton: true,
      hideScanFrequencyButton: true,
      accessories: [{
        type: 'valve',
        name: 'Persistent HAP valve',
        persistState: true,
        data: { open: 'AABB', close: 'CCDD' }
      }]
    });
    const accessories = await new Promise((resolve, reject) => {
      platform.accessories(resolve).catch(reject);
    });
    const firstInstance = accessories[0];
    const active = firstInstance.serviceManager.getCharacteristic(hap.Characteristic.Active);

    await writeCharacteristic(active, hap.Characteristic.Active.ACTIVE);
    expect(device.sentHexCodes).to.deep.equal(['AABB']);

    const Valve = require('../accessories/valve');
    const restored = new Valve(() => {}, {
      name: 'Persistent HAP valve',
      persistState: true,
      data: { open: 'AABB', close: 'CCDD' }
    });

    expect(restored.state.active).to.equal(hap.Characteristic.Active.ACTIVE);
    expect(restored.state.inUse).to.equal(hap.Characteristic.InUse.IN_USE);

    await new Promise(resolve => setTimeout(resolve, 250));
    expect(restored.serviceManager.getCharacteristic(hap.Characteristic.Active).value)
      .to.equal(hap.Characteristic.Active.ACTIVE);
    expect(restored.serviceManager.getCharacteristic(hap.Characteristic.InUse).value)
      .to.equal(hap.Characteristic.InUse.IN_USE);
    expect(device.sentHexCodes).to.deep.equal(['AABB']);
  });

  it('accepts a SetDuration write and reports the configured timer value to HomeKit', async () => {
    const { accessory } = await getValve();
    const duration = accessory.serviceManager.getCharacteristic(hap.Characteristic.SetDuration);

    expect(duration.props.minValue).to.equal(0);
    expect(duration.props.maxValue).to.equal(3600);
    expect(duration.props.minStep).to.equal(1);

    await writeCharacteristic(duration, 300);
    expect(await duration.handleGetRequest()).to.equal(300);
    expect(accessory.state.setDuration).to.equal(300);

    await writeCharacteristic(duration, 3600);
    expect(await duration.handleGetRequest()).to.equal(3600);
    // HAP-NodeJS clamps out-of-range numeric writes to the declared maximum.
    await writeCharacteristic(duration, 3601);
    expect(await duration.handleGetRequest()).to.equal(3600);
    expect(accessory.state.setDuration).to.equal(3600);
  });
});
