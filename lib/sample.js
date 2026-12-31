// Built-in demo manuscript for “用示例文稿试试”.
// It intentionally contains the kinds of damage this tool repairs.

function nchars(s) {
  return [...String(s).replace(/\s+/g, "")].length;
}

const OPENERS = ["过了一会儿，", "又过了片刻，", "夜深了，", "不知过了多久，", "风停了一阵，"];
const WEATHER = [
  "雨从傍晚下到深夜，码头的灯被风吹得忽明忽暗。",
  "石阶上的水汇成细流，沿着旧巷一路往低处走。",
  "远处的汽笛拖得很长，像有人在雾里低声叹气。",
  "窗玻璃蒙着一层白气，映出屋里昏黄的灯影。",
  "潮气顺着门缝钻进来，带着铁锈和海水混在一起的味道。",
];
const ACTIONS = [
  "她把信封翻到背面，指尖在封口处停了很久。",
  "他抬头看了一眼墙上的钟，秒针正不紧不慢地往前走。",
  "桌上的茶已经凉了，杯沿留着一圈浅浅的茶渍。",
  "门外传来脚步声，走到楼梯口又忽然停住。",
  "他握紧了手里的钥匙，金属的凉意一直透到掌心。",
];

function weaveParas(listA, listB, target, paraSize = 130) {
  const paras = [];
  let total = 0;
  let i = 0;
  while (total < target) {
    let p = "";
    let k = 0;
    while (nchars(p) < paraSize && total + nchars(p) < target) {
      const a = listA[i % listA.length];
      const b = listB[(i * 3 + 1) % listB.length];
      const c = ACTIONS[(i * 2 + 1) % ACTIONS.length];
      p += `${i < OPENERS.length ? OPENERS[i] : ""}${a}${c}${(i + k) % 2 === 0 ? b : ""}`;
      i++;
      k++;
    }
    if (p) {
      paras.push(p);
      total += nchars(p);
    } else break;
  }
  return paras;
}

export const SAMPLE_FILE_NAME = "示例文稿-雾港来信.txt";

export function getSampleText() {
  const ch1Paras = weaveParas(WEATHER, ACTIONS, 1250);
  ch1Paras.splice(0, 1, `"你 听,是 不 是 有 人 在 敲 门?"她 低 声 问.${ch1Paras[0].replace(/，/g, ",").replace(/。/g, ".")}`);
  const ch1 = ch1Paras.join("\n");
  const ch2 = weaveParas(
    ["信纸已经泛黄，折痕处磨得发白。", "落款只有一个模糊的“林”字，日期停在十年前的秋天。", "她把信纸对着灯举起来，纸背透出几行更淡的小字。"],
    ["窗外有人撑伞走过，伞面上积着亮晶晶的水。", "他念到一半便停住，像是被某个词绊了一下。", "屋里静得只剩下雨点敲打雨棚的声音。"],
    1200
  ).join("");
  const ch3 = weaveParas(
    ["敲门声不重，却一下一下，很有耐心。", "门开了一条缝，走廊里的灯恰好闪了两下。", "来人没有进门，只把一只旧皮箱放在门槛外。"],
    ["皮箱的铜扣已经发绿，边角磨出了暗色的木纹。", "“这箱子是你父亲留下的。”那人说。", "她怔在门口，半晌才想起让开身子。"],
    1200
  ).join("");
  const ch4 = weaveParas(
    ["灯芯剪短之后，屋里亮了一些。", "皮箱里没有金银，只有一叠写满批注的航海图。", "每一张图的右下角，都画着同一座没有名字的小岛。"],
    ["她想起小时候父亲讲过的故事，心里忽然一紧。", "窗外的雨似乎小了，云层后透出一点灰白。", "那些批注的墨迹深浅不一，显然写了许多年。"],
    620
  ).join("\n");
  const ch5 = weaveParas(
    ["天快亮的时候，她在最后一页夹层里摸到一把钥匙。", "钥匙柄上刻着两个小字：北栈。", "那是码头边早已停用的旧仓库。"],
    ["她几乎立刻就明白了，父亲当年并没有丢掉那批货。", "他把所有线索拆开，藏进了这些看似寻常的旧纸里。", "而昨夜送箱子来的人，显然知道得比说的更多。"],
    1150
  ).join("\n");

  return [
    "书名：雾港来信",
    "作者：示例作者",
    "简介：一封迟到十年的信，让尘封的旧事重新浮出水面。",
    "目录",
    "第一章 雨夜来客 ........ 1",
    "第二章 旧信 ........ 9",
    "第三章 门外的人 ........ 18",
    "",
    "## 第１章 雨夜来客",
    "**第一章 雨夜来客**",
    `　　${ch1}`,
    "求收藏！求推荐票！",
    "最新章节 https://example.com/book/123",
    "",
    `第2章 旧信 信封上的字迹已经模糊。${ch2}第3章 门外的人 敲门声响起时，她正要去关灯。${ch3}（本章完）`,
    "",
    "第四章 灯下",
    `　　${ch4}`,
    "",
    "第五章 真相",
    `　　${ch5}`,
    "",
    "（全书完）",
  ].join("\n");
}
