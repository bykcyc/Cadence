import { describe, it, expect } from 'vitest'
import {
  audioEntries,
  basisChange,
  describeDeviceChange,
  describeDevices,
  outputSplit,
  realDevices,
  resolveRole,
  roleName,
  sameSplit,
  takeBasis,
  trackDeviceKeys,
  type DeviceEntry
} from './devices'

const input = (deviceId: string, label: string, groupId: string): DeviceEntry => ({
  deviceId,
  kind: 'audioinput',
  label,
  groupId
})
const output = (deviceId: string, label: string, groupId: string): DeviceEntry => ({
  deviceId,
  kind: 'audiooutput',
  label,
  groupId
})

const USB_OUT = 'Headphones (USB Audio)'
const HFP_OUT = 'Headset Earphone (Baseus Hands-Free AG Audio)'
const BT_OUT = 'Headphones (Baseus Stereo)'
const USB_MIC = 'Microphone (USB Audio)'
const HFP_MIC = 'Headset Microphone (Baseus Hands-Free AG Audio)'

/** A Windows device list as Chromium shows it: role entries first, then the devices. Defaults on the
 *  USB headphones, communications on the Bluetooth headset's hands-free endpoints. */
function splitList(): DeviceEntry[] {
  return [
    input('default', `Default - ${USB_MIC}`, 'g-usb'),
    input('communications', `Communications - ${HFP_MIC}`, 'g-hfp'),
    input('mic-usb', USB_MIC, 'g-usb'),
    input('mic-hfp', HFP_MIC, 'g-hfp'),
    output('default', `Default - ${USB_OUT}`, 'g-usb'),
    output('communications', `Communications - ${HFP_OUT}`, 'g-hfp'),
    output('out-usb', USB_OUT, 'g-usb'),
    output('out-hfp', HFP_OUT, 'g-hfp'),
    output('out-bt', BT_OUT, 'g-bt')
  ]
}

/** Every role on the USB headset. */
function sameList(): DeviceEntry[] {
  return splitList().map((d) =>
    d.deviceId === 'communications'
      ? { ...d, label: `Communications - ${d.kind === 'audioinput' ? USB_MIC : USB_OUT}`, groupId: 'g-usb' }
      : d
  )
}

/** The list after Windows moved the default output to the Bluetooth stereo headphones. */
function movedOutput(list: DeviceEntry[]): DeviceEntry[] {
  return list.map((d) =>
    d.kind === 'audiooutput' && d.deviceId === 'default'
      ? { ...d, label: `Default - ${BT_OUT}`, groupId: 'g-bt' }
      : d
  )
}

describe('audioEntries()', () => {
  it('keeps the audio entries as plain objects and drops cameras', () => {
    const list = audioEntries([
      { deviceId: 'default', kind: 'audioinput', label: 'Default - Mic', groupId: 'g1' },
      { deviceId: 'cam', kind: 'videoinput', label: 'Camera', groupId: 'g2' },
      { deviceId: 'o1', kind: 'audiooutput', label: '', groupId: '' }
    ])
    expect(list).toEqual([
      { deviceId: 'default', kind: 'audioinput', label: 'Default - Mic', groupId: 'g1' },
      { deviceId: 'o1', kind: 'audiooutput', label: '', groupId: '' }
    ])
  })
})

describe('resolveRole() / roleName()', () => {
  it('finds the device behind each role by its label', () => {
    const list = splitList()
    expect(resolveRole(list, 'audiooutput', 'default')?.deviceId).toBe('out-usb')
    expect(resolveRole(list, 'audiooutput', 'communications')?.deviceId).toBe('out-hfp')
    expect(resolveRole(list, 'audioinput', 'communications')?.deviceId).toBe('mic-hfp')
    expect(roleName(list, 'audioinput', 'default')).toBe(USB_MIC)
    expect(roleName(list, 'audiooutput', 'communications')).toBe(HFP_OUT)
  })

  it('copes with a translated prefix or none at all', () => {
    const ru = [output('default', `По умолчанию - ${USB_OUT}`, 'g-usb'), output('out-usb', USB_OUT, 'g-usb')]
    expect(roleName(ru, 'audiooutput', 'default')).toBe(USB_OUT)
    const bare = [output('default', USB_OUT, 'g-usb'), output('out-usb', USB_OUT, 'g-usb')]
    expect(resolveRole(bare, 'audiooutput', 'default')?.deviceId).toBe('out-usb')
  })

  it('tells devices with the same name apart by their group', () => {
    const list = [
      output('default', 'Default - Speakers (USB Audio)', 'g2'),
      output('a', 'Speakers (USB Audio)', 'g1'),
      output('b', 'Speakers (USB Audio)', 'g2')
    ]
    expect(resolveRole(list, 'audiooutput', 'default')?.deviceId).toBe('b')
  })

  it('prefers the full label over a shorter one that also ends it', () => {
    const list = [
      output('default', 'Default - Speakers - Monitor (HDMI)', 'g'),
      output('a', 'Monitor (HDMI)', 'g'),
      output('b', 'Speakers - Monitor (HDMI)', 'g')
    ]
    expect(resolveRole(list, 'audiooutput', 'default')?.deviceId).toBe('b')
    expect(roleName(list, 'audiooutput', 'default')).toBe('Speakers - Monitor (HDMI)')
  })

  it('without names, resolves by group only when the group has one device', () => {
    const blank = splitList().map((d) => ({ ...d, label: '' }))
    expect(resolveRole(blank, 'audiooutput', 'default')?.deviceId).toBe('out-usb')
    const twoInGroup = [...blank, output('out-usb-2', '', 'g-usb')]
    expect(resolveRole(twoInGroup, 'audiooutput', 'default')).toBeNull()
  })

  it('falls back to the role label without its prefix, and is empty without the role', () => {
    const list = [output('default', 'Default - Unknown Speakers', 'g9')]
    expect(roleName(list, 'audiooutput', 'default')).toBe('Unknown Speakers')
    expect(roleName(list, 'audiooutput', 'communications')).toBe('')
    expect(roleName([output('default', 'Default', '')], 'audiooutput', 'default')).toBe('')
  })

  it('lists the real devices without the role entries', () => {
    expect(realDevices(splitList(), 'audiooutput').map((d) => d.deviceId)).toEqual([
      'out-usb',
      'out-hfp',
      'out-bt'
    ])
  })
})

describe('outputSplit()', () => {
  it('names both devices when calls play elsewhere than the recorded default output', () => {
    expect(outputSplit(splitList())).toEqual({ call: HFP_OUT, recorded: USB_OUT })
  })

  it('is null when both roles are the same device, or there is no communications entry', () => {
    expect(outputSplit(sameList())).toBeNull()
    expect(outputSplit(splitList().filter((d) => d.deviceId !== 'communications'))).toBeNull()
    expect(outputSplit([])).toBeNull()
  })

  it('tells a split from the group ids when the names are hidden', () => {
    const blank = splitList().map((d) => ({ ...d, label: '' }))
    expect(outputSplit(blank)).not.toBeNull()
    expect(outputSplit(sameList().map((d) => ({ ...d, label: '' })))).toBeNull()
  })

  it('compares the role labels without their prefixes when no device matches', () => {
    const list = [
      output('default', 'Default - Speakers A', ''),
      output('communications', 'Communications - Speakers A', '')
    ]
    expect(outputSplit(list)).toBeNull()
    list[1] = output('communications', 'Communications - Speakers B', '')
    expect(outputSplit(list)).toEqual({ call: 'Speakers B', recorded: 'Speakers A' })
  })

  it('sameSplit() compares by the names', () => {
    expect(sameSplit(null, null)).toBe(true)
    expect(sameSplit({ call: 'a', recorded: 'b' }, { call: 'a', recorded: 'b' })).toBe(true)
    expect(sameSplit({ call: 'a', recorded: 'b' }, { call: 'a', recorded: 'c' })).toBe(false)
    expect(sameSplit(null, { call: 'a', recorded: 'b' })).toBe(false)
  })
})

describe('trackDeviceKeys()', () => {
  it('follows the default output for system audio', () => {
    expect(trackDeviceKeys('system', 'mic-usb', true)).toEqual([{ kind: 'audiooutput', deviceId: 'default' }])
  })

  it('follows the default mic when none is chosen', () => {
    for (const id of [null, 'default']) {
      expect(trackDeviceKeys('mic', id, false)).toEqual([{ kind: 'audioinput', deviceId: 'default' }])
    }
  })

  it('follows the chosen mic, and the default one too while it stands in', () => {
    expect(trackDeviceKeys('mic', 'communications', false)).toEqual([
      { kind: 'audioinput', deviceId: 'communications' }
    ])
    expect(trackDeviceKeys('mic', 'mic-usb', true)).toEqual([
      { kind: 'audioinput', deviceId: 'mic-usb' },
      { kind: 'audioinput', deviceId: 'default' }
    ])
  })
})

describe('takeBasis() / basisChange()', () => {
  const systemKeys = trackDeviceKeys('system', null, false)

  it('sees no change in the same list, nor when an unrelated device comes or goes', () => {
    const basis = takeBasis(systemKeys, splitList())
    expect(basisChange(basis, splitList())).toBeNull()
    expect(basisChange(basis, [...splitList(), output('hdmi', 'HDMI Output', 'g-hdmi')])).toBeNull()
    expect(basisChange(basis, splitList().filter((d) => d.deviceId !== 'out-bt'))).toBeNull()
  })

  it('reports a default output that Windows moved to another device', () => {
    const basis = takeBasis(systemKeys, splitList())
    expect(basisChange(basis, movedOutput(splitList()))).toBe(`default output "${USB_OUT}" -> "${BT_OUT}"`)
  })

  it('reports a move to another device of the same name (group id only)', () => {
    const basis = takeBasis(systemKeys, splitList())
    const sameName = splitList().map((d) =>
      d.kind === 'audiooutput' && d.deviceId === 'default' ? { ...d, groupId: 'g-usb-2' } : d
    )
    expect(basisChange(basis, sameName)).not.toBeNull()
  })

  it('does not take names that became visible for a change', () => {
    const blank = splitList().map((d) => ({ ...d, label: '' }))
    const basis = takeBasis(systemKeys, blank)
    expect(basisChange(basis, splitList())).toBeNull()
  })

  it('reports an entry that appeared or went away', () => {
    const micKeys = trackDeviceKeys('mic', 'mic-hfp', true)
    const withoutHeadset = splitList().filter((d) => d.deviceId !== 'mic-hfp')
    const basis = takeBasis(micKeys, withoutHeadset)
    expect(basisChange(basis, withoutHeadset)).toBeNull()
    expect(basisChange(basis, splitList())).toBe(`selected input appeared: "${HFP_MIC}"`)
    const live = takeBasis(trackDeviceKeys('mic', 'mic-hfp', false), splitList())
    expect(basisChange(live, withoutHeadset)).toBe(`selected input went away (was "${HFP_MIC}")`)
  })

  it('reports a default mic that appeared when there was none', () => {
    const basis = takeBasis(trackDeviceKeys('mic', null, true), [])
    expect(basisChange(basis, [])).toBeNull()
    expect(basisChange(basis, splitList())).toBe(`default input appeared: "${USB_MIC}"`)
  })
})

describe('describeDevices() / describeDeviceChange()', () => {
  it('lists the roles and the devices', () => {
    const text = describeDevices(splitList())
    expect(text).toContain(`output: default "${USB_OUT}", communications "${HFP_OUT}", devices`)
    expect(text).toContain(`"${BT_OUT}"`)
    expect(text).toContain(`input: default "${USB_MIC}"`)
    expect(describeDevices([])).toBe('output: no devices; input: no devices')
  })

  it('describes a moved default and added or removed devices', () => {
    const before = splitList().filter((d) => d.deviceId !== 'out-bt')
    const after = movedOutput(splitList()).filter((d) => d.deviceId !== 'mic-hfp')
    const text = describeDeviceChange(before, after)
    expect(text).toContain(`default output "${USB_OUT}" -> "${BT_OUT}"`)
    expect(text).toContain(`output added: "${BT_OUT}"`)
    expect(text).toContain(`input removed: "${HFP_MIC}"`)
    expect(text).not.toContain('communications')
  })

  it('says nothing when only names became visible or nothing changed', () => {
    const blank = splitList().map((d) => ({ ...d, label: '' }))
    expect(describeDeviceChange(blank, splitList())).toBe('')
    expect(describeDeviceChange(splitList(), splitList())).toBe('')
  })

  it('notes a role that appeared or disappeared', () => {
    const noOutputs = splitList().filter((d) => d.kind === 'audioinput')
    expect(describeDeviceChange(splitList(), noOutputs)).toContain(`default output "${USB_OUT}" -> none`)
  })
})
