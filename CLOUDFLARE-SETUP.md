# 用 Cloudflare 远程访问 Herdchestra 工作台

在自己的电脑上运行 OMP，出门后用手机浏览器打开 HTTPS 地址。手机无需安装 VPN 客户端，工作电脑也无需公网 IP。以下域名、邮箱、路径均为示例，请换成自己的值。

**本方案先通过 Cloudflare Access 验证邮箱，再用管理器令牌登录工作台。** 不使用九位 PIN。只在同一可信子网使用手机时，可先看[局域网直连](MOBILE-SETUP.md)，输入 `/web lan` 开启局域网访问并查看地址和 PIN，无需配置 Cloudflare。

Cloudflare Access 不保护局域网直连和 `/web wan` 开启的公网地址。若只希望通过 Cloudflare 远程访问，用 `/web off` 关闭两个入口，设置 `HERD_OMP_UI_LAN=off` 并重启普通模式的管理器。请为隧道配置与管理器一致的固定端口。避免使用会自动上云的 `--fixed` 模式。

## 1　怎么选线路

**第一次配置，先用 A。** 如果工作电脑到 Cloudflare 的 UDP 连接经常不稳定，增加 B 做对比。如果手头已有一台可信服务器，且它到工作电脑的 SSH 连接稳定，再考虑 C。可以只开其中一条。

| 方案 | 手机收藏的地址 | 在哪里运行 cloudflared | 它连接到哪里 |
| --- | --- | --- | --- |
| A　自动协议 | `https://omp.example.com/` | 工作电脑 | 电脑上的 `127.0.0.1:37421` |
| B　固定 HTTP/2 | `https://omp-h2.example.com/` | 工作电脑，单独进程 | 同一个 `127.0.0.1:37421` |
| C　跳板机中转 | `https://omp-de.example.com/` | 跳板机 | 跳板机上的 `127.0.0.1:24986`，再经 SSH 到工作电脑 |

```text
手机浏览器 → Cloudflare Access 邮箱验证 → Cloudflare Tunnel
  A → 工作电脑上的 cloudflared（自动选择协议） ──┐
  B → 工作电脑上的 cloudflared（固定 HTTP/2） ─┼→ 同一个 OMP 工作台
  C → 跳板机上的 cloudflared → SSH 反向转发 ───┘
```

A 默认优先用 QUIC，无法建立 UDP 连接时可退回 HTTP/2。B 固定的是 **cloudflared 到 Cloudflare** 这一段。三条线路的浏览器与工作台都只用 Socket.IO 长轮询，不升级到 WebSocket。C 改变了 Cloudflare 到工作电脑的路径，多一次中转也可能更慢。如果连邮箱登录页都打不开，先排查手机到 Cloudflare 的连接。参见 [Tunnel 协议选项](https://developers.cloudflare.com/tunnel/reference/run-parameters/#protocol)。

**两台电脑共用跳板机时先看第 6 节**，再按表分别配置。只开 A 或 B 可跳过第 4、6 节。

## 2　准备工作电脑

1. 准备已在 Cloudflare 生效的域名、可管理 DNS 和 Zero Trust 的账号，以及能收到验证码的个人邮箱。只给要使用的线路分配新子域名，不覆盖已有站点。
2. 用密码管理器为这台电脑生成并保管高强度随机令牌，在管理器和连接它的 OMP 的私有启动环境中设置相同的 `HERD_OMP_UI_TOKEN`。不要把令牌加入代理配置、链接或项目文件。若管理器已运行，先安全重启。进入项目目录，启动已加载工作台扩展的 `omp`。若需要临时加载，执行 `omp -e "/完整路径/Herdchestra/src/ui/main.mjs"`。保留这个会话，关闭电脑休眠。
3. 本机点击托盘图标会自动附带一次性 `#pair=` 配对码进入工作台（本机、局域网与远程访问统一走配对码通道，不再免密直通）。管理器默认使用随机高端口；把全文的 `37421` 换成实际监听端口。在工作电脑执行下面的检查。看到 `ok` 和 `browserLogin` 为 `true`、`localAccess` 为 `false`，且 `service` 是 `herd-omp-ui-manager` 才继续。

```bash
curl -fsS --max-time 5 http://127.0.0.1:37421/api/health
```

4. 依照 [Cloudflare 下载说明](https://developers.cloudflare.com/tunnel/downloads/) 安装当前版 `cloudflared`。管理隧道的可信电脑和表中实际运行连接器的机器都需要安装。可在工作电脑上管理隧道。本文用 macOS / Linux 终端，跳板机使用 Linux 和 OpenSSH。以下示例均假设连接器能访问所在机器的回环地址，容器内的 `127.0.0.1` 通常指容器自身。
5. 连接器或 SSH 转发均使用工作台的**回环地址**，不要指向局域网 IP，也不要把工作台端口映射到公网。连接器需要能向 Cloudflare 发起出站连接，A 检查 UDP 和 TCP 7844，B、C 按示例检查 TCP 7844。参见 [连接预检](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/troubleshoot-tunnels/connectivity-prechecks/)。

若要比较多条线路，可在首次启动 OMP **之前**按第 7 节设置监控变量。只用一条线路时跳过。

## 3　先限制谁能访问，再创建隧道

### 在 Cloudflare 控制台配置 Access

1. 打开 **Zero Trust → Integrations → Identity providers**，如未启用 **One-time PIN**，选择 **Add new identity provider** 添加[邮箱验证码登录](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/)。
2. 进入 **Access controls → Applications**，为每个启用的域名分别创建[自托管应用](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)。选择 **Self-hosted and private → Add public hostname**，填写完整的主机名，路径留空，让首页、`/api/*` 和 `/socket.io/` 都受保护。
3. 添加 [Allow 策略](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)，规则选 **Include → Emails**，只填本人邮箱，例如 `me@example.com`。登录方式只选 One-time PIN，会话时长可设为 24 小时。访问人员完全相同的应用可复用该策略。不要允许 Everyone、整个邮箱后缀或 Bypass。
4. 保存后记录团队名和每个应用各自的 [Application Audience (AUD) Tag](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/#get-your-aud-tag)。团队网址若为 `my-team.cloudflareaccess.com`，团队名只填 `my-team`。在各应用的 **Edit → Additional settings** 查看 AUD。确认没有其他按路径放行的应用。

### 在可信管理电脑创建独立隧道

本文用[本地管理的命名隧道](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/)，方便同时指定不同的传输协议。只运行你需要的 `create` 行。已有正确账号的 `cert.pem` 时跳过登录。

```bash
umask 077
cloudflared tunnel login
cloudflared tunnel create herd-a
cloudflared tunnel create herd-b
cloudflared tunnel create herd-c1
cloudflared tunnel list
```

浏览器授权时选择自己的域名。记下每条隧道的 UUID 和生成的 `<UUID>.json` 路径。**此时先不创建 DNS 记录。**

- `cert.pem` 能管理账号下的隧道，留在可信管理电脑。只把各自的 JSON 凭据经已核实主机身份的加密通道交给对应的连接器。C 的凭据交给跳板机上运行 C 的专用用户，工作电脑的 SSH 私钥始终留在工作电脑。
- 凭据目录权限设为 `0700`，文件设为 `0600`。不要将证书、凭据、管理器令牌、登录链接或浏览器数据发给别人或提交到仓库。详见 [Tunnel 凭据权限](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/tunnel-permissions/)。
- A、B 请使用不同 UUID。若同一隧道下运行两个副本，访问者无法通过两个域名固定选择其中一个连接器。

## 4　仅 C 需要配置跳板机

工作电脑主动向跳板机建立 SSH 连接。跳板机收到的请求沿连接返回工作电脑。跳板机可在任何合适的地区，示例里的 `de` 只是便于识别的名称。

**信任边界**　公网 DNS 只指向 Cloudflare 隧道，无需新增公网 Web 端口。工作电脑仍须能访问跳板机已有的 SSH 服务，Cloudflare 也能看到连接器的出口 IP。Cloudflare 和跳板机都参与处理工作台流量，跳板机管理员能接触转发的内容。只使用自己管理或充分信任的机器。

### 4.1　在工作电脑准备专用密钥

先确认以下文件名未被占用。如果已有同名密钥，另选名称，避免覆盖。将新生成的 **.pub 公钥**交给跳板机管理员。

```bash
ssh-keygen -t ed25519 -f "$HOME/.ssh/herd-c1" -C herd-c1
```

### 4.2　在跳板机限制转发权限

让管理员创建普通用户 `herd-link1`，只允许专用公钥认证，不授予 sudo。将公钥写入该用户的 `~/.ssh/authorized_keys`，确保属主正确，`.ssh` 权限 `0700`、文件 `0600`。另用普通用户运行 cloudflared，不给转发账号读取隧道凭据的权限。

管理员在 `/etc/ssh/sshd_config` 末尾为这个用户增加独立的 [Match 配置](https://man.openbsd.org/sshd_config#PermitListen)。先确认系统版本支持这些选项，且没有更早的匹配规则覆盖它们。

```text
Match User herd-link1
    AuthenticationMethods publickey
    AllowTcpForwarding remote
    PermitListen 127.0.0.1:24986
    GatewayPorts no
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTTY no
    MaxSessions 0
```

`MaxSessions 0` 禁止该账号打开交互式会话和文件传输子系统，仍允许端口转发。保留现有管理连接，执行 `sudo sshd -t`。检查通过后按发行版重载 SSH 服务，例如 Debian 上的 `sudo systemctl reload ssh`，用另一个窗口确认管理员仍能登录。若配置检查失败，恢复刚才的修改，先不要重载。

### 4.3　在工作电脑启动反向转发

把 `JUMP_HOST` 换成你私下掌握的跳板机 SSH 地址或已配置的 SSH 别名。首次连接时，通过服务器控制台或管理员独立核实 SSH 主机指纹，确认后再接受。SSH 端口非默认值时在用户名之前加 `-p 实际端口`。

```bash
ssh -NT -i "$HOME/.ssh/herd-c1" -o IdentitiesOnly=yes \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -R 127.0.0.1:24986:127.0.0.1:37421 herd-link1@JUMP_HOST
```

保持此终端运行。按 [OpenSSH 的 -R 语法](https://man.openbsd.org/ssh.1#R)，左侧 `127.0.0.1:24986` 在跳板机监听，右侧 `127.0.0.1:37421` 由工作电脑访问。两端不能填反。

**在跳板机的管理员终端**检查监听和转发。只应看到回环地址。若出现 `0.0.0.0`、`[::]` 或公网地址，立即停止转发并检查 `GatewayPorts`。带外部主机名的健康响应应显示 `ok: true`，但**不能有 `localAccess: true`**。

```bash
ss -lnt 'sport = :24986'
curl -fsS --max-time 5 -H 'Host: omp-de.example.com' http://127.0.0.1:24986/api/health
```

## 5　为每条线路配置并发布入口

### 5.1　在连接器所在机器写配置

每个连接器用一份独立的[配置文件](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/)。下表给出三份文件的差异。只有 A 和 B 可以使用同一个工作台端口，C 填跳板机本地转发端口。

| 配置项 | A　工作电脑 | B　工作电脑 | C　跳板机 |
| --- | --- | --- | --- |
| 文件名 | `herd-a.yml` | `herd-b.yml` | `herd-c1.yml` |
| `protocol` | `auto` | `http2` | `http2` |
| `hostname` 和 `httpHostHeader` | `omp.example.com` | `omp-h2.example.com` | `omp-de.example.com` |
| 验证通过后的 `service` | `http://127.0.0.1:37421` | `http://127.0.0.1:37421` | `http://127.0.0.1:24986` |
| `tunnel` 与凭据 | herd-a 的 UUID 和 JSON | herd-b 的 UUID 和 JSON | herd-c1 的 UUID 和 JSON |
| `audTag` | A 应用的 AUD | B 应用的 AUD | C 应用的 AUD |

把模板保存到运行用户的 `~/.cloudflared/` 目录。以 A 为例，将两处 `UUID_A` 都换成隧道 UUID，`credentials-file` 改为本机凭据的**绝对路径**，填写真实团队名、域名和应用 AUD。创建 B 或 C 时，逐项替换上表所有差异。第一轮均保留 `http_status:403`，先验证邮箱拦截。

```yaml
tunnel: UUID_A
credentials-file: /home/alice/.cloudflared/UUID_A.json
protocol: auto
ingress:
  - hostname: omp.example.com
    service: http_status:403
    originRequest:
      httpHostHeader: omp.example.com
      access:
        required: true
        teamName: my-team
        audTag:
          - "AUD_A"
  - service: http_status:404
```

最后的 `404` 用于拒绝未匹配的主机名。保持 [Access 令牌校验](https://developers.cloudflare.com/tunnel/reference/origin-parameters/#access)开启。转发整个站点，保留浏览器的 `Origin`、`Cookie`、`Authorization`、`X-Herd-Browser` 和代理的 `CF-Connecting-IP`、`X-Forwarded-For` 等转发标记。原样转发 `/socket.io/` 的 GET、POST 和查询参数，不缓存响应。**`httpHostHeader` 必须保留手机访问的域名，不得改写成回环地址或移除转发标记。** 否则外部请求可能被误认为本机直连。

在每台机器上按需另开终端启动对应连接器。以下以 A 为例，B、C 将第一行分别改成 `name=herd-b` 或 `name=herd-c1`。

```bash
name=herd-a
cfg="$HOME/.cloudflared/$name.yml"
cloudflared tunnel --config "$cfg" ingress validate &&
  cloudflared tunnel --config "$cfg" run
```

### 5.2　在管理电脑发布并检查 DNS

确认 Access 应用已保存，连接器已连接。以下命令只执行已准备好的线路，每个域名执行一次。如果域名已有记录，先查清用途，不要强制覆盖。

```bash
cloudflared tunnel route dns herd-a omp.example.com
cloudflared tunnel route dns herd-b omp-h2.example.com
cloudflared tunnel route dns herd-c1 omp-de.example.com
```

在 Cloudflare DNS 控制台确认每条都是已代理的 [CNAME 记录](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/dns/)，目标为对应的 `<UUID>.cfargotunnel.com`。C 不要创建指向跳板机 IP 的 A 或 AAAA 记录。

用没有登录过的浏览器窗口打开对应地址，确认能看到 Cloudflare 邮箱登录页。也可在终端按域名分别检查，以下命令只显示状态码，不输出登录跳转参数。

```bash
host=omp.example.com
for path in / /api/bootstrap '/socket.io/?EIO=4&transport=polling'; do
  curl --max-time 15 -sS -o /dev/null -w "$path %{http_code}\n" "https://$host$path"
done
```

邮箱验证模式下，未登录请求通常返回 `302` 并跳转至团队登录页。只有 `403` 不能证明 Access 已生效，因为模板也会返回 `403`。若验证邮箱前已看到工作台登录页或会话数据，先停在此步检查应用主机名和策略。

### 5.3　接通工作台并用手机登录

1. 在对应 YAML 里只替换 `service: http_status:403` 这一行。例如 C 改成 `service: http://127.0.0.1:24986`。保持原有缩进，保留最后的 `404`。仅停止当前线路的前台进程，重新执行 5.1 的校验和启动命令。再做一次未登录检查。
2. 在手机浏览器输入该线路的 HTTPS 地址，用白名单邮箱完成 Cloudflare 验证。已有有效的 Access 登录时可能自动通过。
3. 在新的隐私窗口通过邮箱验证后，打开该域名的 `/api/health`，确认 `localAccess` 和 `lanAccess` 均不为 `true`。返回首页应看到工作台令牌登录页。如果直接看到会话或要求输入九位 PIN，请停止转发，检查回环目标、`httpHostHeader` 和转发标记。
4. 确认是自己配置的 HTTPS 域名，再在工作台登录页输入第 2 节配置的管理器令牌。仅自己的可信设备可勾选「在此浏览器保持登录」。核对工作目录和会话，刷新后确认仍可使用。不同域名须分别登录，同一台电脑的不同入口应显示同一组会话。

## 6　一台跳板机连接两台不同的工作电脑

**可以共用跳板机。两台电脑各自运行 OMP，各自主动建立一条 SSH 反向转发。** 最容易出错的是把第二个域名仍指向第一个端口。建议每台电脑各用一个子域名、一个 Access 应用、一条命名隧道和一组转发凭据，便于单独维护和撤销。

| 配置位置 | 工作电脑 1 | 工作电脑 2 |
| --- | --- | --- |
| 电脑自己的工作台端口 | `127.0.0.1:37421` | `127.0.0.1:37421`，可相同 |
| 跳板机上的监听地址 | `127.0.0.1:24986` | `127.0.0.1:24988`，必须不同 |
| SSH 用户和专属密钥名 | `herd-link1` / `herd-c1` | `herd-link2` / `herd-c2` |
| C 入口域名 | `omp-de.example.com` | `omp2-de.example.com` |
| Access 应用 | 电脑 1 专用 AUD | 电脑 2 专用 AUD |
| 跳板机上的隧道和配置 | `herd-c1` / `herd-c1.yml` | `herd-c2` / `herd-c2.yml` |
| 跳板机上的 `service` | `http://127.0.0.1:24986` | `http://127.0.0.1:24988` |

### 已有第一台，怎么加第二台

1. **Cloudflare 和管理电脑**　按第 3 节为 `omp2-de.example.com` 单独配置应用和允许访问的邮箱。运行 `cloudflared tunnel create herd-c2`，安全传送它自己的 JSON。若两台电脑属于不同的人，分别管理白名单，避免把两个人加入同一个允许策略。
2. **工作电脑 2 和跳板机**　重复第 4 节。用新密钥 `herd-c2`，新建 SSH 用户 `herd-link2`，保留第一台的配置。复制完整的 `Match` 块，将用户名改为 `herd-link2`，将 `PermitListen` 改为 `127.0.0.1:24988`。验证并重载后，只在工作电脑 2 执行下面的命令。

```bash
ssh -NT -i "$HOME/.ssh/herd-c2" -o IdentitiesOnly=yes \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -R 127.0.0.1:24988:127.0.0.1:37421 herd-link2@JUMP_HOST
```

3. **跳板机**　分别检查两个端口，按第 5 节为 `herd-c2.yml` 配置新 UUID、JSON 路径、`hostname`、`httpHostHeader` 和 AUD。使用独立的连接器进程和服务名，先保留 `403`。如果手动指定了 metrics 端口，两进程也要各用一个回环端口。
4. **管理电脑**　运行 `cloudflared tunnel route dns herd-c2 omp2-de.example.com`。按 5.2 验证邮箱拦截，再将第 2 条隧道的服务切到 `http://127.0.0.1:24988`。不要把两台电脑注册成同一个隧道的两个副本。
5. **手机验收**　在两台电脑上各准备一个容易辨认的不同项目。分别打开两个地址，使用各自独立的管理器令牌登录，确认目录与会话归属。两个健康检查都会返回同一服务名，仅凭 `ok` 无法区分电脑。无任务运行时，可暂时停止电脑 2 的 SSH 转发，确认电脑 1 刷新后仍可使用，电脑 2 无法连接。恢复转发后再测一次。

**共享主机的限制**　`PermitListen` 只限制账号能建立哪些监听，不限制跳板机上的其他进程访问已有回环端口。SSH 透明转发不添加代理标记；能访问该端口的人可能取得工作台的本机权限。**不要把工作台转发给有不可信用户的跳板机。** 不同 Unix 账号不能隔离同一网络空间内的回环地址。若用户之间互不信任，请分用独立的受信任虚拟机，分别运行 SSH 服务和连接器。

**单独停用电脑 2**　先停 `herd-c2` 连接器，移除它的 DNS 记录，关闭电脑 2 的 SSH 转发。永久下线时撤销其专用公钥、隧道凭据及相关登录。确认外部入口已不可达后，最后移除专用 Access 应用。不要删除电脑 1 仍在用的策略或重启整台跳板机。

## 7　比较真实网络质量

在**各自工作电脑**上把环境变量交给启动工作台管理器的进程。首次启动时，在运行 `omp` 前执行对应的一行。已运行的管理器不会因另开终端而改变配置，待任务完成后按原启动方式安全重启管理器并刷新浏览器。

```bash
# 电脑 1 同时启用了 A、B、C
export HERD_OMP_NETWORK_HOSTS=omp.example.com,omp-h2.example.com,omp-de.example.com
```

```bash
# 电脑 2 也分别配置了自己的 A、B、C 时才这样填
export HERD_OMP_NETWORK_HOSTS=omp2.example.com,omp2-h2.example.com,omp2-de.example.com
```

- **仅一个入口**时不要设置该变量，在「设置 → 网络诊断」手动测试。自动比较只接受两个或三个不同的主机名。不要填 `https://` 或路径，非默认端口须保留。
- **按顺序标记**。两个入口依次显示为 A、B，即使第二个走跳板机，界面仍标作 B。已有 A、B 时把 C 追加到末尾。不要重排或混填另一台电脑的域名，否则同一标签下会混入不同线路的历史。
- **同条件比较**。手机在同一网络下依次打开各入口，登录后各保持前台几分钟。工作台每 30 秒通过 Socket.IO 长轮询采样，切到后台暂停。去「设置 → 网络诊断」比较 24 小时、7 天、30 天和累计的延迟、抖动、超时、断线及样本量。
- **看清统计范围**。每台工作电脑独立汇总。邮箱页打不开、工作台会话建立前的失败不会进入这组统计。没有样本不代表没有故障。升级时保留原管理器地址、域名顺序和该电脑自己的 `~/.omp/herd-omp-ui/browsers/` 数据目录，两台电脑不要共用登录库或会话目录。

## 8　长期运行和排查

前台命令适合试通。长期使用时，用系统服务分别托管每个 `cloudflared` 进程和工作电脑上的 `ssh -NT` 进程。每个服务使用独立名称、正确的运行用户和绝对路径，设置断线重启及重试间隔。SSH 首次核实主机指纹后可设置 `StrictHostKeyChecking=yes` 和 `BatchMode=yes`，并确保服务能通过专用密钥完成非交互认证。保活参数只负责发现断线，自动重连需要服务管理器。重启后验证工作台本身也已运行。

| 现象 | 按顺序检查 |
| --- | --- |
| 手机打不开邮箱页 | 比较 Wi-Fi 与移动网络，检查 DNS、证书、团队登录域名及浏览器限制。C 仍要经过 Cloudflare。 |
| 邮箱验证前已显示工作台登录页 | 立即停掉对应连接器，检查 Access 域名、路径和放行规则，恢复第 5 节的拒绝配置后重新验收。 |
| 邮箱验证后仍为 403 | 检查允许的邮箱、是否已替换临时 `403`、团队名和该应用的 AUD，保留令牌校验。 |
| 隧道离线或出现 1033 | 检查对应连接器进程、UUID、凭据权限和出站网络。A 可能已经回退到 HTTP/2。 |
| 隧道正常但出现 502 | 在工作电脑检查 `37421`。C 再从跳板机检查 `24986` 或 `24988`，确认 SSH 转发仍在，且 YAML 服务地址和端口匹配。 |
| SSH 提示远程端口转发失败 | 检查端口占用、当前账号的 `PermitListen` 以及命令中的绑定地址。不要通过放开公网监听解决。 |
| 工作台登录失败、连错电脑或反复掉线 | 逐项核对域名 → 隧道 UUID → 回环端口 → SSH 用户 → 工作电脑。确认 `Host`、`Origin`、`Authorization` 和转发标记已保留，管理器已加载正确令牌。检查 `/socket.io/` 的 GET、POST 是否被缓存、提前中止或重定向到过期的 Access 登录页。 |
| 有一条线路需要回退 | 先用已验证的其他入口，再停有问题的连接器，恢复该线路之前的配置，逐项复验。保留 Access 防护及原工作台数据。 |
