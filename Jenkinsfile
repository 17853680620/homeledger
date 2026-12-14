// 家账簿 HomeLedger 流水线 —— Jenkins(NAS) 构建 → 本机 Harbor → 就地部署 NAS
//
// 沿用 mm-studio 的成熟套路（webhook 秒级触发 + SCM 轮询兜底 + 不可变 tag + 失败自动回滚 + 禁止并发），
// 差异只有三点：
//   ① 只部署 NAS 一处（/volume1/docker/homeledger，就地，不搬家）；
//   ② 没有数据库迁移与多角色 worker；
//   ③ 测试阶段跑仓库自带的静态自检 + 全部回归套件，失败即中止、不构建不部署。
pipeline {
  agent any

  parameters {
    gitParameter(name: 'BRANCH',
                 type: 'PT_BRANCH',
                 defaultValue: 'origin/main',
                 branchFilter: '.*',
                 quickFilterEnabled: true,
                 description: '选择要发布的分支')
    booleanParam(name: 'CONFIRM_DEPLOY', defaultValue: false, description: '部署前人工确认（仅手动发布勾选，轮询构建勿开）')
    booleanParam(name: 'DRY_RUN', defaultValue: false, description: '只构建不部署')
  }

  options {
    timestamps()
    timeout(time: 30, unit: 'MINUTES')
    buildDiscarder(logRotator(numToKeepStr: '30'))
    skipDefaultCheckout()
    // webhook 与 SCM 轮询同时触发 → 两个构建并发重建容器 → 旧容器退出、新容器停在 Created → 服务下线。
    // 目标机侧还有 flock 互斥做第二道保险（见 scripts/remote-deploy.sh）。
    disableConcurrentBuilds()
  }

  environment {
    // 用 127.0.0.1:5000 而不是 localhost:5000：两者的 docker 凭据是分开存的，
    // 这样 homeledger 用自己的 Harbor robot，不会动到 mm-studio 那条流水线在用的凭据
    REGISTRY = '127.0.0.1:5000'
    REPO     = 'homeledger/app'
    SERVICE  = 'homeledger'
    // 测试容器用的 Node 镜像（NAS 上已有；node:sqlite 免开关需要 ≥ 22.13）
    NODE_IMAGE = 'node:22-slim'
  }

  stages {

    stage('检出') {
      steps {
        script {
          checkout scmGit(
            branches: [[name: params.BRANCH ?: 'origin/main']],
            userRemoteConfigs: [[
              url: 'git@github.com:17853680620/homeledger.git',
              credentialsId: 'github-account-key'
            ]],
            extensions: [
              [$class: 'CleanBeforeCheckout'],
              // 浅克隆：CI 只需要 tip 那一个提交，整仓历史从 GitHub 拉在当前链路上太慢
              [$class: 'CloneOption', shallow: true, depth: 1, noTags: true]
            ]
          )
        }
        sh 'git rev-parse --short=7 HEAD'
      }
    }

    stage('测试') {
      // 唯一的自动闸门：静态自检 + 10 个回归套件（含权限与安全）。失败即中止 → 不构建、不部署。
      // 两个坑：
      //   ① docker 守护进程在宿主机上 → 挂载源必须是**宿主机路径**（容器里的 $PWD 在宿主机上不存在）
      //   ② 以 Jenkins 用户身份跑（--user），否则 node_modules 落成 root 属主，cleanWs 清不掉
      steps {
        sh '''
          set -eu
          echo "[test] 在 ${NODE_IMAGE} 容器里跑静态自检 + 全部回归套件"
          WORKSPACE_ON_HOST="${JENKINS_HOME_ON_HOST:-/volume1/docker/jenkins/jenkins_home}/workspace/${JOB_NAME}"
          docker run --rm --name "homeledger-ci-${BUILD_NUMBER}" \
            --user "$(id -u):$(id -g)" -e HOME=/tmp \
            -v "${WORKSPACE_ON_HOST}:/w" -w /w "${NODE_IMAGE}" sh -c '
              set -eu
              npm ci --no-audit --no-fund
              node test/selfcheck-static.js
              node test/run-all.js
            '
        '''
      }
    }

    stage('构建并推送') {
      steps {
        script {
          env.GITSHA = sh(script: 'git rev-parse --short=7 HEAD', returnStdout: true).trim()
          env.TAG = "${env.BUILD_NUMBER}-${env.GITSHA}"
          env.IMAGE = "${REGISTRY}/${REPO}"
        }
        sh '''
          set -eu
          echo "[build] ${IMAGE}:${TAG} (branch=${BRANCH})"
          # 构建重试：镜像源偶发抖动会让整条流水线挂，同一个镜像稍后又拉得下来 → 多给几次机会
          for attempt in 1 2 3 4; do
            if docker build --network host -t "${IMAGE}:${TAG}" -f Dockerfile . ; then
              break
            fi
            if [ "$attempt" = "4" ]; then
              echo "[build] 四次都失败，放弃"
              exit 1
            fi
            echo "[build] 第 ${attempt} 次失败，等 $((attempt * 30))s 重试（镜像源抖动）"
            sleep $((attempt * 30))
          done
          docker push "${IMAGE}:${TAG}"
        '''
      }
    }

    stage('部署确认') {
      when { expression { params.CONFIRM_DEPLOY } }
      steps {
        // 超时自动拒绝：防轮询误触发时无限等待占住 executor
        timeout(time: 10, unit: 'MINUTES') {
          input message: "确认发布 ${IMAGE}:${TAG} → NAS（会重建 homeledger 容器，数据卷不动）？", ok: '发布'
        }
      }
    }

    stage('部署') {
      when { expression { !params.DRY_RUN } }
      steps {
        sh '''
          set -eu
          export IMAGE TAG SERVICE
          export SERVICE_DIR_OVERRIDE="${WORKSPACE}/deploy"
          export DEPLOY_ROOT=/volume1/docker
          export HEALTH_URL='http://127.0.0.1:5111/healthz'
          echo "=== 部署到 NAS（${DEPLOY_ROOT}/${SERVICE}）==="
          bash scripts/deploy.sh
        '''
      }
    }
  }

  post {
    success { echo "✅ homeledger(${BRANCH}) 部署成功：${IMAGE}:${TAG}（DRY_RUN=${DRY_RUN}）" }
    failure  { echo '❌ 流水线失败。若在「测试」阶段：看上面 [test] 段最后的 FAIL 行（不会构建也不会部署）。若在「部署」阶段：remote-deploy.sh 已自动回滚（首次部署则还原部署前的 compose），看构建日志里 [remote-deploy] 段。' }
    always   { cleanWs(notFailBuild: true) }
  }
}
