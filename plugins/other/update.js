import cfg from "../../lib/config/config.js"
import fs from "node:fs/promises"
import { Restart } from "./restart.js"

let uping = false

export class update extends plugin {
  typeName = "TRSS-Yunzai"
  constructor() {
    super({
      name: "更新",
      dsc: "#更新 #强制更新",
      event: "message",
      priority: -Infinity,
      rule: [
        {
          reg: "^#更新日志",
          fnc: "updateLog",
        },
        {
          reg: "^#(安?静)?(强制)?更新",
          fnc: "update",
        },
        {
          reg: "^#全部(安?静)?(强制)?更新$",
          fnc: "update",
          permission: "master",
        },
      ],
    })
  }

  get quiet() {
    return /^#(全部)?(安?静)/.test(this.e.msg)
  }

  exec(cmd, plugin, opts = {}) {
    if (plugin) opts.cwd = `plugins/${plugin}`
    return Bot.exec(cmd, opts)
  }

  init() {
    this.e = {
      isMaster: true,
      logFnc: "[自动更新]",
      msg: "#全部静更新",
      reply: msg => Bot.sendMasterMsg(msg),
    }
    if (cfg.bot.update_time || cfg.bot.update_cron)
      this.addCleanup(this.stopAutoUpdate, this.restoreAutoUpdate)
    if (cfg.bot.update_time) this.autoUpdate()

    this.task = []
    if (cfg.bot.update_cron)
      for (const i of Array.isArray(cfg.bot.update_cron)
        ? cfg.bot.update_cron
        : [cfg.bot.update_cron])
        this.task.push({
          name: "定时更新",
          cron: i,
          fnc: this.runAutoUpdate.bind(this),
        })
  }

  runAutoUpdate(reschedule = false) {
    if (this.updateStopped) return Promise.resolve(false)
    const pending = (this.updateOperations ??= new Set())
    const operation = Promise.resolve()
      .then(() => (this.updateStopped ? false : this.update()))
      .finally(() => {
        pending.delete(operation)
        if (reschedule) this.autoUpdate()
      })
    pending.add(operation)
    return operation
  }

  autoUpdate(delay = cfg.bot.update_time * 60000) {
    if (this.updateStopped) return
    this.updateDelay = delay
    this.updateDeadline = Date.now() + delay
    const timer = setTimeout(() => {
      if (this.updateTimer !== timer || this.updateStopped) return
      this.updateTimer = null
      return this.runAutoUpdate(true)
    }, delay)
    this.updateTimer = timer
  }

  stopAutoUpdate() {
    this.updateStopped = true
    this.updateRemaining = this.updateTimer
      ? Math.max(0, this.updateDeadline - Date.now())
      : (this.updateDelay ?? null)
    clearTimeout(this.updateTimer)
    this.updateTimer = null
    return Promise.allSettled(this.updateOperations ?? [])
  }

  restoreAutoUpdate() {
    this.updateStopped = false
    if (this.updateRemaining !== null) this.autoUpdate(this.updateRemaining)
  }

  /**
   * 逐个更新选中的仓库，每轮结束后统一安装依赖并重启。
   * @returns {Promise<boolean>} 接受更新请求时返回 true，权限不足、更新中或插件不存在时返回 false。
   */
  async update() {
    if (!this.e.isMaster) return false
    if (uping) {
      await this.reply("正在更新，请稍候再试")
      return false
    }

    uping = true
    this.isUp = false
    this.isPkgUp = false
    try {
      const all = this.e.msg.startsWith("#全部")
      const names = all ? ["", ...(await fs.readdir("plugins"))] : [undefined]
      for (const name of names) {
        this.typeName = "TRSS-Yunzai"
        try {
          const plugin = await this.getPlugin(name)
          if (plugin === false) {
            if (!all) return false
            continue
          }
          await this.runUpdate(plugin)
        } catch (error) {
          const msg = `${this.typeName} 更新失败：${error.message}`
          logger.error(`${this.e.logFnc} ${msg}`)
          await this.reply(msg)
        }
      }
      if (this.isPkgUp) await this.updatePackage()
      if (this.isUp) this.restart()
      return true
    } finally {
      uping = false
    }
  }

  async getPlugin(plugin = this.e.msg.replace(/#(安?静)?(强制)?更新(日志)?/, "")) {
    if (!plugin) return ""
    for (const i of [plugin, `${plugin}-Plugin`, `${plugin}-plugin`])
      if (await Bot.fsStat(`plugins/${i}/.git`)) {
        this.typeName = i
        return i
      }
    return false
  }

  /**
   * 读取 Git 命令结果，失败时终止当前仓库的更新。
   * @param {string} plugin 插件目录名，空字符串表示主程序。
   * @param {...string} args Git 子命令和参数。
   * @returns {Promise<string>} 命令的标准输出。
   */
  async git(plugin, ...args) {
    const { error, stdout, stderr, raw } = await this.exec(["git", ...args], plugin, {
      quiet: true,
    })
    if (error) {
      if (args[0] === "fetch") throw new Error("获取远端代码失败，请检查网络、仓库权限和上游分支")
      if (args[0] === "merge")
        throw new Error(`无法安全合并，请先处理本地改动。\n${stderr || stdout || error.message}`)
      throw new Error(stderr || stdout || error.message)
    }
    // 保留文件名开头的空格和状态列的固定宽度。
    return args.includes("-z") ? String(raw.stdout) : stdout
  }

  /**
   * 获取上游分支，按更新模式快进或重置，根据提交和本地修改判断是否需要重启。
   * @param {string} [plugin] 插件目录名，留空时更新主程序。
   * @returns {Promise<void>} 当前仓库处理完成。
   */
  async runUpdate(plugin = "") {
    const { remote, ref } = await this.getRemoteBranch(plugin)
    if (!remote || remote === "." || !ref?.startsWith("refs/heads/")) {
      const msg = `跳过更新 ${this.typeName}：当前分支未配置远程上游分支`
      logger.mark(`${this.e.logFnc} ${msg}`)
      if (!this.quiet) await this.reply(msg)
      return
    }

    const force = /^#(全部)?(安?静)?强制更新/.test(this.e.msg)
    const type = force ? "强制更新" : "更新"
    logger.mark(`${this.e.logFnc} 开始${type} ${this.typeName}`)
    if (!this.quiet) await this.reply(`开始${type} ${this.typeName}`)

    // 只使用本次成功获取的分支，远端分支删除时不会重置到过期的本地引用。
    await this.git(plugin, "fetch", "--", remote, ref)
    const target = await this.git(plugin, "rev-parse", "--verify", "FETCH_HEAD")
    const before = await this.git(plugin, "rev-parse", "HEAD")
    let restored = []
    let ahead = false
    if (force) {
      const status = await this.git(plugin, "status", "--porcelain", "-uno", "--no-renames", "-z")
      restored = status
        .split("\0")
        .filter(Boolean)
        .map(line => line.slice(3))
      await this.checkUntracked(plugin, target)
      await this.git(plugin, "reset", "--hard", target)
    } else if (before !== target) {
      const counts = await this.git(
        plugin,
        "rev-list",
        "--left-right",
        "--count",
        `${before}...${target}`,
      )
      const [local, upstream] = counts.split(/\s+/).map(Number)
      if (local && upstream) throw new Error("本地和远端都有独立提交，请手动合并后再更新")
      ahead = local > 0
      if (upstream) {
        await this.git(
          plugin,
          "merge",
          "--ff-only",
          "--no-autostash",
          "--no-overwrite-ignore",
          target,
        )
      }
    }

    const after = await this.git(plugin, "rev-parse", "HEAD")
    const changed = before !== after
    if (changed || restored.length) {
      this.isUp = true
      const files = changed
        ? await this.git(plugin, "diff", "--name-only", "--no-renames", "-z", before, after)
        : ""
      if (
        [...files.split("\0"), ...restored].some(file =>
          /(^|\/)(package\.json|pnpm-workspace\.yaml)$/.test(file),
        )
      )
        this.isPkgUp = true
    }
    const time = await this.git(plugin, "log", "-1", "--pretty=%cd", "--date=format:%F %T")
    if (changed) {
      if (!this.quiet) await this.reply(`${this.typeName} 更新成功\n更新时间：${time}`)
      await this.reply(await this.getLog(plugin, before, after))
    } else if (restored.length) {
      await this.reply(`${this.typeName} 已将本地修改的文件恢复到远端版本`)
    } else if (!this.quiet) {
      const status = ahead ? "本地版本领先远端，已保留本地提交" : "已是最新"
      await this.reply(`${this.typeName} ${status}\n最后更新时间：${time}`)
    }
    logger.mark(`${this.e.logFnc} 最后更新时间：${time}`)
  }

  /**
   * 检查目标提交新增的路径，防止强制重置覆盖未跟踪文件。
   * @param {string} plugin 插件目录名，空字符串表示主程序。
   * @param {string} target 本次获取的目标提交。
   * @returns {Promise<void>} 路径安全时完成，有冲突时抛出错误。
   */
  async checkUntracked(plugin, target) {
    // 从目标版本看，本地缺失的路径可能被未跟踪文件或目录占用。
    const paths = await this.git(
      plugin,
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=D",
      "-z",
      target,
    )
    const root = plugin ? `plugins/${plugin}` : "."
    const directories = new Set()
    for (const file of paths.split("\0")) {
      if (!file) continue
      let path = ""
      for (const part of file.split("/")) {
        path = path ? `${path}/${part}` : part
        if (directories.has(path)) continue
        try {
          const stat = await fs.lstat(`${root}/${path}`)
          if (path === file || !stat.isDirectory())
            throw new Error(`路径 ${path} 与本地文件冲突，请先备份并移走冲突文件`)
          directories.add(path)
        } catch (error) {
          if (error.code === "ENOENT") break
          throw error
        }
      }
    }
  }

  /**
   * 读取当前本地分支配置的上游远程名称和分支引用。
   * @param {string} [plugin] 插件目录名，留空时读取主程序仓库。
   * @returns {Promise<{remote?: string, ref?: string}>} 上游信息，未配置时对应字段为空。
   */
  async getRemoteBranch(plugin) {
    const branch = await this.git(plugin, "branch", "--show-current")
    if (!branch) return {}

    const stdout = await this.git(
      plugin,
      "for-each-ref",
      "--format=%(upstream:remotename)%09%(upstream:remoteref)",
      "--",
      `refs/heads/${branch}`,
    )
    const [remote, ref] = stdout.split("\t")
    return { remote, ref }
  }

  async getRemoteUrl(branch, hide, ...args) {
    if (branch) {
      const url = (await this.exec(["git", "config", `remote.${branch}.url`], ...args)).stdout
      return hide ? url.replace(/\/\/([^@]+)@/, "//") : url
    }

    const ret = await this.exec("git config -l", ...args)
    const urls = {}
    for (const i of ret.stdout.match(/remote\..*?\.url=.+/g) || []) {
      const branch = i.replace(/remote\.(.*?)\.url=.+/g, "$1")
      const url = i.replace(/remote\..*?\.url=/g, "")
      urls[branch] = hide ? url.replace(/\/\/([^@]+)@/, "//") : url
    }
    return urls
  }

  async updatePackage() {
    await this.reply("开始更新依赖")
    return this.exec("pnpm install")
  }

  restart() {
    new Restart(this.e).restart()
  }

  /**
   * 生成指定仓库的更新日志和上游仓库地址。
   * @param {string} [plugin] 插件目录名，留空时读取主程序仓库。
   * @param {string} [before] 更新前的提交，省略时展示最近的提交。
   * @param {string} [after] 更新后的提交。
   * @returns {Promise<object | string>} 更新日志消息，回退版本时展示提交变化。
   */
  async getLog(plugin = "", before, after) {
    const range = before ? `${before}..${after}` : "HEAD"
    const output = await this.git(
      plugin,
      "log",
      "-100",
      "--pretty=[%cd] %s",
      "--date=format:%F %T",
      range,
    )
    const log = output.split("\n").filter(line => line && !line.includes("Merge branch"))
    if (!log.length)
      return before ? `${this.typeName} 版本变更：${before.slice(0, 8)} → ${after.slice(0, 8)}` : ""

    const msg = [`${plugin || "TRSS-Yunzai"} 更新日志，共${log.length}条`, log.join("\n\n")]
    const end = await this.getRemoteUrl((await this.getRemoteBranch(plugin)).remote, true, plugin)
    if (end) msg.push(end)

    return Bot.makeForwardArray(msg)
  }

  async updateLog() {
    const plugin = await this.getPlugin()
    if (plugin === false) return false
    return this.reply(await this.getLog(plugin))
  }
}
